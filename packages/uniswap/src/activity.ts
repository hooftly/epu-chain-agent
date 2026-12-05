import { type Address, type Hex, type PublicClient, parseAbi, parseAbiItem } from "viem";

/** A v3 pool's swap, emitted by the pool. */
export const V3_SWAP_EVENT = parseAbiItem(
  "event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)",
);

/**
 * A v4 swap, emitted by the PoolManager with the pool's ID and the fee it charged. That fee
 * includes any protocol fee, which v4 charges on top of the pool's LP fee.
 */
export const V4_SWAP_EVENT = parseAbiItem(
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
);

/** A v3 pool's protocol fee setting: a divisor of the fee for each input token, 0 for none. */
const V3_FEE_PROTOCOL_ABI = parseAbi([
  "function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8 feeProtocol, bool)",
]);

/** A block window, with the hours its blocks' timestamps span. */
export interface BlockWindow {
  fromBlock: bigint;
  toBlock: bigint;
  hours: number;
}

/**
 * A pool's swaps over a window. Each token's volume adds every swap's amount of it, either way.
 * `feeVolume` weights each swap's amount by the fee the trader paid, and `lpFeeVolume` by the part
 * of it the pool's liquidity providers keep after any protocol fee. Valued in USD on one token's
 * side, they estimate those fees: a fee is charged on the input only, which is worth about the
 * same as the output.
 */
export interface SwapActivity extends BlockWindow {
  swaps: number;
  volume0: bigint;
  volume1: bigint;
  feeVolume0: bigint;
  feeVolume1: bigint;
  lpFeeVolume0: bigint;
  lpFeeVolume1: bigint;
}

/**
 * One swap's amounts, the fee the trader paid and the part liquidity providers keep, both in
 * hundredths of a bip. The LP part may be fractional: a v3 protocol fee is a fraction of the fee.
 */
export interface SwapAmounts {
  amount0: bigint;
  amount1: bigint;
  fee: number;
  lpFee: number;
}

const abs = (x: bigint) => (x < 0n ? -x : x);

/** Add up swaps into volumes and fee-weighted volumes. */
export function sumSwaps(swaps: SwapAmounts[]) {
  let volume0 = 0n;
  let volume1 = 0n;
  let feeVolume0 = 0n;
  let feeVolume1 = 0n;
  let lpFeeVolume0 = 0n;
  let lpFeeVolume1 = 0n;
  for (const s of swaps) {
    const [a0, a1] = [abs(s.amount0), abs(s.amount1)];
    // Fees in billionths, so a fractional LP fee in hundredths of a bip stays exact enough.
    const [fee, lpFee] = [BigInt(Math.round(s.fee * 1000)), BigInt(Math.round(s.lpFee * 1000))];
    volume0 += a0;
    volume1 += a1;
    feeVolume0 += (a0 * fee) / 1_000_000_000n;
    feeVolume1 += (a1 * fee) / 1_000_000_000n;
    lpFeeVolume0 += (a0 * lpFee) / 1_000_000_000n;
    lpFeeVolume1 += (a1 * lpFee) / 1_000_000_000n;
  }
  return {
    swaps: swaps.length,
    volume0,
    volume1,
    feeVolume0,
    feeVolume1,
    lpFeeVolume0,
    lpFeeVolume1,
  };
}

/**
 * What a v3 pool's liquidity providers keep of its fee on a swap: the protocol takes
 * `fee / divisor` of the input token's fee when its divisor is set (`slot0.feeProtocol`, the low
 * four bits for token0 and the high four for token1).
 */
export function v3LpFee(fee: number, feeProtocol: number, token0In: boolean): number {
  const divisor = token0In ? feeProtocol % 16 : feeProtocol >> 4;
  return divisor ? fee - fee / divisor : fee;
}

/**
 * Fetch a block range in pieces, smallest first when a provider refuses: many limit a log query's
 * block range or its number of results. Pieces never overlap or leave a gap.
 */
export async function inChunks<T>(
  get: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>,
  fromBlock: bigint,
  toBlock: bigint,
  step = 2_000n,
  smallest = 50n,
): Promise<T[]> {
  const out: T[] = [];
  let from = fromBlock;
  let size = step;
  while (from <= toBlock) {
    const to = from + size - 1n < toBlock ? from + size - 1n : toBlock;
    try {
      out.push(...(await get(from, to)));
      from = to + 1n;
    } catch (e) {
      if (size <= smallest) throw e;
      size /= 2n;
    }
  }
  return out;
}

/**
 * The window of about `hours` up to the latest block, from the chain's recent block times, so it
 * holds on any chain. `hours` in the result is what the blocks' timestamps actually span.
 */
export async function recentWindow(client: PublicClient, hours = 24): Promise<BlockWindow> {
  const latest = await client.getBlock();
  const sample = latest.number > 1_000n ? 1_000n : latest.number;
  const past = await client.getBlock({ blockNumber: latest.number - sample });
  const perBlock = sample > 0n ? Number(latest.timestamp - past.timestamp) / Number(sample) : 12;
  const wanted = Math.round((hours * 3600) / Math.max(perBlock, 0.05));
  const blocks = BigInt(Math.min(Math.max(wanted, 1), 200_000));
  const fromBlock = latest.number >= blocks ? latest.number - blocks + 1n : 0n;
  const start = await client.getBlock({ blockNumber: fromBlock });
  return {
    fromBlock,
    toBlock: latest.number,
    hours: Number(latest.timestamp - start.timestamp) / 3600,
  };
}

/**
 * A v3 pool's swaps over a window. Its fee is the same on every swap; the protocol's share of it
 * is read as the pool sets it at the window's end, and taken from the swap's input token.
 */
export async function v3Activity(
  client: PublicClient,
  pool: Address,
  fee: number,
  window: BlockWindow,
): Promise<SwapActivity> {
  // Read before the logs, not with them: a page of logs can fill a batched response on its own.
  const slot0 = await client.readContract({
    address: pool,
    abi: V3_FEE_PROTOCOL_ABI,
    functionName: "slot0",
    blockNumber: window.toBlock,
  });
  const feeProtocol = slot0[5];
  const logs = await inChunks(
    (fromBlock, toBlock) =>
      client.getLogs({ address: pool, event: V3_SWAP_EVENT, fromBlock, toBlock, strict: true }),
    window.fromBlock,
    window.toBlock,
  );
  return {
    ...window,
    ...sumSwaps(
      logs.map((l) => ({
        amount0: l.args.amount0,
        amount1: l.args.amount1,
        fee,
        // On v3 a positive amount is what the pool received: the input.
        lpFee: v3LpFee(fee, feeProtocol, l.args.amount0 > 0n),
      })),
    ),
  };
}

/**
 * A v4 pool's swaps over a window, from the PoolManager, each with the fee it charged. Liquidity
 * providers keep the pool's LP fee (`lpFee`, the key's fee for a pool without hooks); any protocol
 * fee is charged on top of it.
 */
export async function v4Activity(
  client: PublicClient,
  poolManager: Address,
  poolId: Hex,
  lpFee: number,
  window: BlockWindow,
): Promise<SwapActivity> {
  const logs = await inChunks(
    (fromBlock, toBlock) =>
      client.getLogs({
        address: poolManager,
        event: V4_SWAP_EVENT,
        args: { id: poolId },
        fromBlock,
        toBlock,
        strict: true,
      }),
    window.fromBlock,
    window.toBlock,
  );
  return {
    ...window,
    ...sumSwaps(
      logs.map((l) => ({
        amount0: l.args.amount0,
        amount1: l.args.amount1,
        fee: l.args.fee,
        lpFee: Math.min(lpFee, l.args.fee),
      })),
    ),
  };
}
