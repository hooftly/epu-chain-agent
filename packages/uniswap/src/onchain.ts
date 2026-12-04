import { type Address, type ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import { getAddress, type PublicClient, parseAbi, zeroAddress } from "viem";

export const FEE_TIERS = [100, 500, 3_000, 10_000] as const;
export const TWAP_SECONDS = 1_800;
export const HISTORY_SAMPLES = 48;
/** Seconds per history window; samples are spaced evenly in blocks across it. */
export const HISTORY_WINDOWS = {
  "1h": 3_600,
  "24h": 86_400,
  "7d": 604_800,
  "30d": 2_592_000,
} as const;
export type HistoryWindow = keyof typeof HISTORY_WINDOWS;

const FACTORY_ABI = parseAbi(["function getPool(address, address, uint24) view returns (address)"]);
const POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)",
]);
const ERC20_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
]);
const MULTICALL3_ABI = parseAbi(["function getEthBalance(address) view returns (uint256)"]);

export interface V3Pool {
  address: Address;
  fee: number;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  liquidity: bigint;
}

/** A price of `base` in units of `quote`, with where and when it was read (Property 14). */
export interface Price {
  base: Address;
  quote: Address;
  price: number;
  source: string;
  blockNumber: bigint;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The Trading API's native-asset address maps to the wrapped token for pool lookups. */
export function poolToken(profile: ChainProfile, token: Address): Address {
  return eq(token, NATIVE_TOKEN) ? profile.wrappedNative : token;
}

/** Decimals of each token: the profile's, else read onchain. The native asset has 18. */
export async function decimalsOf(
  client: PublicClient,
  profile: ChainProfile,
  tokens: Address[],
): Promise<number[]> {
  const known = tokens.map((t) =>
    eq(t, NATIVE_TOKEN) ? 18 : profile.tokens.find((k) => eq(k.address, t))?.decimals,
  );
  const missing = tokens.filter((_, i) => known[i] === undefined);
  const fetched = missing.length
    ? await client.multicall({
        contracts: missing.map((address) => ({
          address,
          abi: ERC20_ABI,
          functionName: "decimals" as const,
        })),
        allowFailure: false,
      })
    : [];
  let j = 0;
  return known.map((d) => d ?? Number(fetched[j++]));
}

/** Every v3 pool for a pair across the standard fee tiers, with its in-range liquidity. */
export async function findV3Pools(
  client: PublicClient,
  profile: ChainProfile,
  a: Address,
  b: Address,
  blockNumber?: bigint,
): Promise<V3Pool[]> {
  const [x, y] = [poolToken(profile, a), poolToken(profile, b)];
  if (eq(x, y)) return [];
  const [token0, token1] = x.toLowerCase() < y.toLowerCase() ? [x, y] : [y, x];
  const addresses = await client.multicall({
    contracts: FEE_TIERS.map((fee) => ({
      address: profile.uniswap.v3Factory,
      abi: FACTORY_ABI,
      functionName: "getPool" as const,
      args: [token0, token1, fee] as const,
    })),
    allowFailure: false,
    blockNumber,
  });
  const found = FEE_TIERS.map((fee, i) => ({ fee, address: addresses[i] as Address })).filter(
    (p) => p.address !== zeroAddress,
  );
  if (found.length === 0) return [];
  const [liquidities, [decimals0, decimals1]] = await Promise.all([
    client.multicall({
      contracts: found.map((p) => ({
        address: p.address,
        abi: POOL_ABI,
        functionName: "liquidity" as const,
      })),
      allowFailure: false,
      blockNumber,
    }),
    decimalsOf(client, profile, [token0, token1]),
  ]);
  return found.map((p, i) => ({
    address: getAddress(p.address),
    fee: p.fee,
    token0: getAddress(token0),
    token1: getAddress(token1),
    decimals0: decimals0 as number,
    decimals1: decimals1 as number,
    liquidity: liquidities[i] as bigint,
  }));
}

/**
 * The pool holding the most of both tokens (the largest product of its two balances), among pools
 * with liquidity at the current price, or null. A pool's in-range liquidity can be inflated
 * cheaply by a narrow position at the current price; its balances take real capital to raise.
 */
export async function deepestByReserves(
  client: PublicClient,
  pools: V3Pool[],
  blockNumber?: bigint,
): Promise<V3Pool | null> {
  const live = pools.filter((p) => p.liquidity > 0n);
  if (live.length <= 1) return live[0] ?? null;
  const balances = await Promise.all(
    live.flatMap((p) =>
      [p.token0, p.token1].map((t) =>
        client.readContract({
          address: t,
          abi: ERC20_ABI,
          functionName: "balanceOf",
          args: [p.address],
          blockNumber,
        }),
      ),
    ),
  );
  let best: V3Pool | null = null;
  let most = -1n;
  live.forEach((p, i) => {
    const score = (balances[2 * i] as bigint) * (balances[2 * i + 1] as bigint);
    if (score > most) [best, most] = [p, score];
  });
  return best;
}

/** The pool with the most in-range liquidity, or null. */
export function deepest(pools: V3Pool[]): V3Pool | null {
  return pools.reduce<V3Pool | null>(
    (best, p) => (best === null || p.liquidity > best.liquidity ? p : best),
    null,
  );
}

const Q96 = 2 ** 96;

/**
 * token1 per token0, decimal-adjusted, from sqrtPriceX96. Display and valuation only: floating
 * point keeps the relative error near 1e-15 at any magnitude, where fixed point would round
 * very small prices to zero.
 */
export function priceFromSqrt(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  return (Number(sqrtPriceX96) / Q96) ** 2 * 10 ** (decimals0 - decimals1);
}

/** token1 per token0, decimal-adjusted, from a tick. */
export function priceFromTick(tick: number, decimals0: number, decimals1: number): number {
  return 1.0001 ** tick * 10 ** (decimals0 - decimals1);
}

function orient(pool: V3Pool, base: Address, oneInZero: number): { quote: Address; price: number } {
  const b = eq(base, pool.token0) ? "0" : eq(base, pool.token1) ? "1" : null;
  if (b === null) throw new Error(`token ${base} is not in pool ${pool.address}`);
  return b === "0"
    ? { quote: pool.token1, price: oneInZero }
    : { quote: pool.token0, price: 1 / oneInZero };
}

/** Spot price of `base` from the pool's current slot0, for display. */
export async function spotPrice(
  client: PublicClient,
  pool: V3Pool,
  base: Address,
  blockNumber?: bigint,
): Promise<Price> {
  const at = blockNumber ?? (await client.getBlockNumber());
  const [sqrtPriceX96] = await client.readContract({
    address: pool.address,
    abi: POOL_ABI,
    functionName: "slot0",
    blockNumber: at,
  });
  const { quote, price } = orient(
    pool,
    base,
    priceFromSqrt(sqrtPriceX96, pool.decimals0, pool.decimals1),
  );
  return { base, quote, price, source: `uniswap-v3:${pool.address}:slot0`, blockNumber: at };
}

/** Time-weighted price over `seconds` from the pool's oracle; null if the pool can't answer. */
export async function twapPrice(
  client: PublicClient,
  pool: V3Pool,
  base: Address,
  seconds: number = TWAP_SECONDS,
  blockNumber?: bigint,
): Promise<Price | null> {
  const at = blockNumber ?? (await client.getBlockNumber());
  let cumulatives: readonly bigint[];
  try {
    [cumulatives] = await client.readContract({
      address: pool.address,
      abi: POOL_ABI,
      functionName: "observe",
      args: [[seconds, 0]],
      blockNumber: at,
    });
  } catch {
    return null;
  }
  const [c0, c1] = cumulatives as [bigint, bigint];
  const delta = c1 - c0;
  const span = BigInt(seconds);
  // Round toward negative infinity, as the Uniswap oracle library does.
  let tick = delta / span;
  if (delta < 0n && delta % span !== 0n) tick -= 1n;
  const { quote, price } = orient(
    pool,
    base,
    priceFromTick(Number(tick), pool.decimals0, pool.decimals1),
  );
  return {
    base,
    quote,
    price,
    source: `uniswap-v3:${pool.address}:twap${seconds}s`,
    blockNumber: at,
  };
}

async function pairPrice(
  client: PublicClient,
  profile: ChainProfile,
  base: Address,
  quote: Address,
  mode: "spot" | "twap",
  blockNumber: bigint,
): Promise<Price | null> {
  const pool = deepest(await findV3Pools(client, profile, base, quote, blockNumber));
  if (!pool || pool.liquidity === 0n) return null;
  return mode === "spot"
    ? spotPrice(client, pool, poolToken(profile, base), blockNumber)
    : twapPrice(client, pool, poolToken(profile, base), TWAP_SECONDS, blockNumber);
}

/**
 * USD price of a token, taking the profile's reference stablecoin as one dollar. Uses the deepest
 * direct pool to the stablecoin, else the deepest route through the wrapped native token.
 */
export async function usdPrice(
  client: PublicClient,
  profile: ChainProfile,
  token: Address,
  opts: { mode: "spot" | "twap"; blockNumber?: bigint },
): Promise<Price | null> {
  const at = opts.blockNumber ?? (await client.getBlockNumber());
  const stable = profile.referenceStable;
  const t = poolToken(profile, token);
  if (eq(t, stable)) {
    return { base: token, quote: stable, price: 1, source: "reference-stable", blockNumber: at };
  }
  const direct = await pairPrice(client, profile, t, stable, opts.mode, at);
  if (direct) return { ...direct, base: token };
  if (eq(t, profile.wrappedNative)) return null;
  const [leg1, leg2] = await Promise.all([
    pairPrice(client, profile, t, profile.wrappedNative, opts.mode, at),
    pairPrice(client, profile, profile.wrappedNative, stable, opts.mode, at),
  ]);
  if (!leg1 || !leg2) return null;
  return {
    base: token,
    quote: stable,
    price: leg1.price * leg2.price,
    source: `${leg1.source}+${leg2.source}`,
    blockNumber: at,
  };
}

export interface PriceSample {
  block: bigint;
  timestamp: number;
  price: number;
}

/**
 * 48 slot0 samples evenly spaced in blocks across the window, read at those past blocks. The
 * client's transport should batch, so the reads go out as one JSON-RPC batch.
 */
export async function priceHistory(
  client: PublicClient,
  pool: V3Pool,
  base: Address,
  window: HistoryWindow,
  opts: { blockTimeSeconds?: number; toBlock?: bigint } = {},
): Promise<{
  samples: PriceSample[];
  pool: Address;
  source: string;
  fromBlock: bigint;
  toBlock: bigint;
}> {
  const toBlock = opts.toBlock ?? (await client.getBlockNumber());
  const span = BigInt(Math.ceil(HISTORY_WINDOWS[window] / (opts.blockTimeSeconds ?? 12)));
  const step = span / BigInt(HISTORY_SAMPLES - 1) || 1n;
  const blocks = Array.from(
    { length: HISTORY_SAMPLES },
    (_, i) => toBlock - step * BigInt(HISTORY_SAMPLES - 1 - i),
  ).filter((b) => b >= 0n);
  const [slots, headers] = await Promise.all([
    Promise.all(
      blocks.map((blockNumber) =>
        client.readContract({
          address: pool.address,
          abi: POOL_ABI,
          functionName: "slot0",
          blockNumber,
        }),
      ),
    ),
    Promise.all(blocks.map((blockNumber) => client.getBlock({ blockNumber }))),
  ]);
  const samples = blocks.map((block, i) => {
    const sqrt = (slots[i] as readonly [bigint, ...unknown[]])[0];
    return {
      block,
      timestamp: Number((headers[i] as { timestamp: bigint }).timestamp),
      price: orient(pool, base, priceFromSqrt(sqrt, pool.decimals0, pool.decimals1)).price,
    };
  });
  return {
    samples,
    pool: pool.address,
    source: `uniswap-v3:${pool.address}:slot0`,
    fromBlock: blocks[0] as bigint,
    toBlock,
  };
}

export interface Balance {
  token: Address;
  amount: bigint;
}

/** Native and ERC-20 balances in one Multicall3 call. Tokens that fail to answer are left out. */
export async function balances(
  client: PublicClient,
  profile: ChainProfile,
  account: Address,
  tokens: Address[],
  blockNumber?: bigint,
): Promise<{ balances: Balance[]; blockNumber: bigint }> {
  const at = blockNumber ?? (await client.getBlockNumber());
  const results = await client.multicall({
    contracts: tokens.map((token) =>
      eq(token, NATIVE_TOKEN)
        ? {
            address: profile.multicall3,
            abi: MULTICALL3_ABI,
            functionName: "getEthBalance" as const,
            args: [account] as const,
          }
        : {
            address: token,
            abi: ERC20_ABI,
            functionName: "balanceOf" as const,
            args: [account] as const,
          },
    ),
    allowFailure: true,
    blockNumber: at,
  });
  const out: Balance[] = [];
  results.forEach((r, i) => {
    if (r.status === "success")
      out.push({ token: tokens[i] as Address, amount: r.result as bigint });
  });
  return { balances: out, blockNumber: at };
}
