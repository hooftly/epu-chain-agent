import type { Address, ChainProfile } from "@epu-chain/shared";
import {
  encodeAbiParameters,
  getAddress,
  type Hex,
  keccak256,
  maxUint128,
  type PublicClient,
  parseAbi,
  toHex,
  zeroAddress,
} from "viem";
import { amountsForLiquidity, feesOwed, sqrtRatioAtTick } from "./liquidity.ts";
import { decimalsOf } from "./onchain.ts";

/** The fee tiers and tick spacings of v3 pools, and of the v4 pools the App uses. */
export const TICK_SPACINGS: Readonly<Record<number, number>> = {
  100: 1,
  500: 10,
  3000: 60,
  10000: 200,
};

const V3_FACTORY_ABI = parseAbi([
  "function getPool(address, address, uint24) view returns (address)",
]);
const V3_POOL_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);
export const V3_NPM_ABI = parseAbi([
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max) params) payable returns (uint256 amount0, uint256 amount1)",
]);
export const V4_POSM_READ_ABI = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function getPoolAndPositionInfo(uint256 tokenId) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, uint256 info)",
  "function getPositionLiquidity(uint256 tokenId) view returns (uint128)",
  "function nextTokenId() view returns (uint256)",
]);
const STATE_VIEW_ABI = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)",
  "function getFeeGrowthInside(bytes32 poolId, int24 tickLower, int24 tickUpper) view returns (uint256 feeGrowthInside0X128, uint256 feeGrowthInside1X128)",
]);

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

/** A v4 pool's ID: the hash of its key. */
export function v4PoolId(key: PoolKey): Hex {
  return keccak256(
    encodeAbiParameters(
      [
        { type: "address" },
        { type: "address" },
        { type: "uint24" },
        { type: "int24" },
        { type: "address" },
      ],
      [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks],
    ),
  );
}

/** Two currencies in pool order. The native asset, address zero, always comes first. */
export function sortCurrencies(a: Address, b: Address): [Address, Address] {
  return BigInt(a) < BigInt(b) ? [getAddress(a), getAddress(b)] : [getAddress(b), getAddress(a)];
}

export interface V4Pool {
  id: Hex;
  key: PoolKey;
  decimals0: number;
  decimals1: number;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  tick: number;
}

/**
 * The v4 pools without hooks for a pair, at the standard fee tiers. Native and wrapped currencies
 * are taken as given: ETH pools and WETH pools are different pools on v4.
 */
export async function findV4Pools(
  client: PublicClient,
  profile: ChainProfile,
  a: Address,
  b: Address,
  blockNumber?: bigint,
): Promise<V4Pool[]> {
  const stateView = profile.uniswap.v4StateView;
  if (!stateView || a.toLowerCase() === b.toLowerCase()) return [];
  const [currency0, currency1] = sortCurrencies(a, b);
  const keys = Object.entries(TICK_SPACINGS).map(([fee, tickSpacing]) => ({
    currency0,
    currency1,
    fee: Number(fee),
    tickSpacing,
    hooks: zeroAddress as Address,
  }));
  const ids = keys.map(v4PoolId);
  const reads = await client.multicall({
    contracts: ids.flatMap((id) => [
      { address: stateView, abi: STATE_VIEW_ABI, functionName: "getSlot0" as const, args: [id] },
      {
        address: stateView,
        abi: STATE_VIEW_ABI,
        functionName: "getLiquidity" as const,
        args: [id],
      },
    ]),
    allowFailure: false,
    blockNumber,
  });
  const found = keys
    .map((key, i) => {
      const [sqrtPriceX96, tick] = reads[2 * i] as readonly [bigint, number, number, number];
      return { key, id: ids[i] as Hex, sqrtPriceX96, tick, liquidity: reads[2 * i + 1] as bigint };
    })
    .filter((p) => p.sqrtPriceX96 > 0n);
  if (!found.length) return [];
  const [decimals0, decimals1] = await decimalsOf(client, profile, [currency0, currency1]);
  return found.map((p) => ({ ...p, decimals0, decimals1 }) as V4Pool);
}

/** A liquidity position, read at one block. Amounts and fees are in base units. */
export interface Position {
  version: "v3" | "v4";
  tokenId: bigint;
  /** The v3 pool's address, or the v4 pool's ID. */
  pool: Address | Hex;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  fee: number;
  tickSpacing: number;
  /** A v4 pool's hooks contract, or null when it has none. */
  hooks: Address | null;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  tick: number;
  inRange: boolean;
  amount0: bigint;
  amount1: bigint;
  fees0: bigint;
  fees1: bigint;
}

const holds = (p: Position) => p.liquidity > 0n || p.fees0 > 0n || p.fees1 > 0n;

function withAmounts(p: Omit<Position, "inRange" | "amount0" | "amount1">): Position {
  const { amount0, amount1 } = amountsForLiquidity(
    p.sqrtPriceX96,
    sqrtRatioAtTick(p.tickLower),
    sqrtRatioAtTick(p.tickUpper),
    p.liquidity,
  );
  // In range as the pool counts it: liquidity is active for tickLower <= tick < tickUpper.
  return { ...p, inRange: p.tick >= p.tickLower && p.tick < p.tickUpper, amount0, amount1 };
}

/** The v3 position manager's ERC-721 IDs owned by `owner`, newest first, up to `limit`. */
async function v3TokenIds(
  client: PublicClient,
  npm: Address,
  owner: Address,
  limit: number,
  blockNumber: bigint,
): Promise<{ ids: bigint[]; owned: number }> {
  const owned = Number(
    await client.readContract({
      address: npm,
      abi: V3_NPM_ABI,
      functionName: "balanceOf",
      args: [owner],
      blockNumber,
    }),
  );
  const indexes = Array.from({ length: Math.min(owned, limit) }, (_, i) => BigInt(owned - 1 - i));
  const ids = indexes.length
    ? ((await client.multicall({
        contracts: indexes.map((i) => ({
          address: npm,
          abi: V3_NPM_ABI,
          functionName: "tokenOfOwnerByIndex" as const,
          args: [owner, i] as const,
        })),
        allowFailure: false,
        blockNumber,
      })) as bigint[])
    : [];
  return { ids, owned };
}

/**
 * The account's v3 positions that hold liquidity or fees, with amounts at the current price and
 * fees from a static `collect` as the owner. Reads at most `limit` positions, newest first.
 */
export async function v3Positions(
  client: PublicClient,
  profile: ChainProfile,
  owner: Address,
  opts: { limit?: number; blockNumber?: bigint; ids?: bigint[] } = {},
): Promise<{ positions: Position[]; owned: number; closed: number }> {
  const npm = profile.uniswap.v3PositionManager;
  const at = opts.blockNumber ?? (await client.getBlockNumber());
  const { ids, owned } = opts.ids
    ? { ids: opts.ids, owned: opts.ids.length }
    : await v3TokenIds(client, npm, owner, opts.limit ?? 50, at);
  if (!ids.length) return { positions: [], owned, closed: 0 };
  const raw = await client.multicall({
    contracts: ids.map((id) => ({
      address: npm,
      abi: V3_NPM_ABI,
      functionName: "positions" as const,
      args: [id] as const,
    })),
    allowFailure: false,
    blockNumber: at,
  });
  const infos = raw.map((r, i) => {
    const [, , token0, token1, fee, tickLower, tickUpper, liquidity] = r as readonly [
      bigint,
      Address,
      Address,
      Address,
      number,
      number,
      number,
      bigint,
      bigint,
      bigint,
      bigint,
      bigint,
    ];
    return { tokenId: ids[i] as bigint, token0, token1, fee, tickLower, tickUpper, liquidity };
  });
  // Fees owed, as `collect` would pay them now. Only the owner may call it, so one call each.
  const fees = await Promise.all(
    infos.map((p) =>
      client
        .simulateContract({
          address: npm,
          abi: V3_NPM_ABI,
          functionName: "collect",
          args: [
            {
              tokenId: p.tokenId,
              recipient: owner,
              amount0Max: maxUint128,
              amount1Max: maxUint128,
            },
          ],
          account: owner,
          blockNumber: at,
        })
        .then((r) => r.result as readonly [bigint, bigint])
        .catch(() => [0n, 0n] as const),
    ),
  );
  const open = infos
    .map((p, i) => ({ ...p, fees0: fees[i]?.[0] ?? 0n, fees1: fees[i]?.[1] ?? 0n }))
    .filter((p) => p.liquidity > 0n || p.fees0 > 0n || p.fees1 > 0n);
  // One slot0 read per pool.
  const pools = [...new Set(open.map((p) => `${p.token0}:${p.token1}:${p.fee}`))];
  const addresses = pools.length
    ? ((await client.multicall({
        contracts: pools.map((k) => {
          const [t0, t1, fee] = k.split(":");
          return {
            address: profile.uniswap.v3Factory,
            abi: V3_FACTORY_ABI,
            functionName: "getPool" as const,
            args: [t0 as Address, t1 as Address, Number(fee)] as const,
          };
        }),
        allowFailure: false,
        blockNumber: at,
      })) as Address[])
    : [];
  const slots = addresses.length
    ? await client.multicall({
        contracts: addresses.map((address) => ({
          address,
          abi: V3_POOL_ABI,
          functionName: "slot0" as const,
        })),
        allowFailure: false,
        blockNumber: at,
      })
    : [];
  const tokens = [...new Set(open.flatMap((p) => [p.token0, p.token1]))];
  const decimals = tokens.length ? await decimalsOf(client, profile, tokens) : [];
  const dec = (t: Address) => decimals[tokens.indexOf(t)] as number;
  const positions = open.map((p) => {
    const i = pools.indexOf(`${p.token0}:${p.token1}:${p.fee}`);
    const [sqrtPriceX96, tick] = slots[i] as readonly [bigint, number, ...unknown[]];
    return withAmounts({
      version: "v3",
      tokenId: p.tokenId,
      pool: getAddress(addresses[i] as Address),
      token0: getAddress(p.token0),
      token1: getAddress(p.token1),
      decimals0: dec(p.token0),
      decimals1: dec(p.token1),
      fee: p.fee,
      tickSpacing: TICK_SPACINGS[p.fee] ?? 0,
      hooks: null,
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      liquidity: p.liquidity,
      sqrtPriceX96,
      tick,
      fees0: p.fees0,
      fees1: p.fees1,
    });
  });
  return { positions, owned, closed: infos.length - open.length };
}

/** Unpack v4 PositionInfo: ticks at bits 8 and 32, above the subscriber flag. */
export function unpackPositionInfo(info: bigint): { tickLower: number; tickUpper: number } {
  const int24 = (x: bigint) => {
    const v = Number(x & 0xffffffn);
    return v >= 0x800000 ? v - 0x1000000 : v;
  };
  return { tickLower: int24(info >> 8n), tickUpper: int24(info >> 32n) };
}

/**
 * The given v4 positions that `owner` holds, with amounts and uncollected fees computed from the
 * pool's fee growth. Positions owned by anyone else, or with nothing left in them, are dropped.
 */
export async function v4Positions(
  client: PublicClient,
  profile: ChainProfile,
  owner: Address,
  ids: readonly bigint[],
  blockNumber?: bigint,
): Promise<{ positions: Position[]; notOwned: bigint[]; closed: number }> {
  const posm = profile.uniswap.v4PositionManager;
  const stateView = profile.uniswap.v4StateView;
  if (!posm || !stateView || !ids.length) return { positions: [], notOwned: [], closed: 0 };
  const at = blockNumber ?? (await client.getBlockNumber());
  const base = await client.multicall({
    contracts: ids.flatMap((id) => [
      { address: posm, abi: V4_POSM_READ_ABI, functionName: "ownerOf" as const, args: [id] },
      {
        address: posm,
        abi: V4_POSM_READ_ABI,
        functionName: "getPoolAndPositionInfo" as const,
        args: [id],
      },
      {
        address: posm,
        abi: V4_POSM_READ_ABI,
        functionName: "getPositionLiquidity" as const,
        args: [id],
      },
    ]),
    allowFailure: true,
    blockNumber: at,
  });
  const notOwned: bigint[] = [];
  const mine = ids.flatMap((tokenId, i) => {
    const ownerOf = base[3 * i];
    const info = base[3 * i + 1];
    const liq = base[3 * i + 2];
    if (
      ownerOf?.status !== "success" ||
      (ownerOf.result as Address).toLowerCase() !== owner.toLowerCase() ||
      info?.status !== "success" ||
      liq?.status !== "success"
    ) {
      notOwned.push(tokenId);
      return [];
    }
    const [key, packed] = info.result as readonly [PoolKey, bigint];
    return [{ tokenId, key, ...unpackPositionInfo(packed), liquidity: liq.result as bigint }];
  });
  if (!mine.length) return { positions: [], notOwned, closed: 0 };
  const salt = (id: bigint) => toHex(id, { size: 32 });
  const reads = await client.multicall({
    contracts: mine.flatMap((p) => {
      const id = v4PoolId(p.key);
      return [
        { address: stateView, abi: STATE_VIEW_ABI, functionName: "getSlot0" as const, args: [id] },
        {
          address: stateView,
          abi: STATE_VIEW_ABI,
          functionName: "getPositionInfo" as const,
          args: [id, posm, p.tickLower, p.tickUpper, salt(p.tokenId)],
        },
        {
          address: stateView,
          abi: STATE_VIEW_ABI,
          functionName: "getFeeGrowthInside" as const,
          args: [id, p.tickLower, p.tickUpper],
        },
      ];
    }),
    allowFailure: false,
    blockNumber: at,
  });
  const tokens = [...new Set(mine.flatMap((p) => [p.key.currency0, p.key.currency1]))];
  const decimals = await decimalsOf(client, profile, tokens);
  const dec = (t: Address) => decimals[tokens.indexOf(t)] as number;
  const all = mine.map((p, i) => {
    const [sqrtPriceX96, tick] = reads[3 * i] as readonly [bigint, number, number, number];
    const [, last0, last1] = reads[3 * i + 1] as readonly [bigint, bigint, bigint];
    const [now0, now1] = reads[3 * i + 2] as readonly [bigint, bigint];
    return withAmounts({
      version: "v4",
      tokenId: p.tokenId,
      pool: v4PoolId(p.key),
      token0: getAddress(p.key.currency0),
      token1: getAddress(p.key.currency1),
      decimals0: dec(p.key.currency0),
      decimals1: dec(p.key.currency1),
      fee: p.key.fee,
      tickSpacing: p.key.tickSpacing,
      hooks: BigInt(p.key.hooks) === 0n ? null : getAddress(p.key.hooks),
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      liquidity: p.liquidity,
      sqrtPriceX96,
      tick,
      fees0: feesOwed(now0, last0, p.liquidity),
      fees1: feesOwed(now1, last1, p.liquidity),
    });
  });
  const positions = all.filter(holds);
  return { positions, notOwned, closed: all.length - positions.length };
}
