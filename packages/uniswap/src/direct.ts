import { type Address, AppError, type ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import { encodePacked, getAddress, type Hex, type PublicClient, parseAbi } from "viem";
import { findV3Pools, poolToken, type V3Pool } from "./onchain.ts";
import type { QuoteInput } from "./trading-api.ts";

// Quotes without the Trading API: the Uniswap v3 QuoterV2, over every v3 pool for the pair and
// the deepest routes through the wrapped native token.

/**
 * QuoterV2 runs each swap and reverts to report the result, so its functions are not marked view
 * onchain. They are declared view here to be called with eth_call through Multicall3; the
 * selectors are the same.
 */
const QUOTER_ABI = parseAbi([
  "function quoteExactInput(bytes path, uint256 amountIn) view returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
  "function quoteExactOutput(bytes path, uint256 amountOut) view returns (uint256 amountIn, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);

/** The deepest pools of each leg tried for a route through the wrapped native token. */
export const LEG_POOLS = 2;

/** One pool of a path, in swap order. Tokens are pool tokens: the wrapped native token for ETH. */
export interface Hop {
  pool: Address;
  fee: number;
  tokenIn: Address;
  tokenOut: Address;
}

export interface DirectQuote {
  source: "direct";
  tradeType: "EXACT_INPUT" | "EXACT_OUTPUT";
  /** As requested: the native token stays the zero address. */
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  /** Lowest output the swap accepts (exact input); equals amountOut for exact output. */
  minimumOut: bigint;
  /** Highest input the swap may take (exact output); equals amountIn for exact input. */
  maximumIn: bigint;
  hops: Hop[];
  /** The route in the Trading API's format, so the UI describes both the same way. */
  routeString: string;
  priceImpactPct: null;
  gasFeeUsd: null;
  gasEstimate: bigint;
  blockNumber: bigint;
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A v3 path in swap order: token, fee, token, and so on. */
export function encodePath(hops: readonly Hop[]): Hex {
  const first = hops[0];
  if (!first) throw new Error("a path needs at least one hop");
  const types: ("address" | "uint24")[] = ["address"];
  const values: (Address | number)[] = [first.tokenIn];
  for (const h of hops) {
    types.push("uint24", "address");
    values.push(h.fee, h.tokenOut);
  }
  return encodePacked(types, values);
}

/** The same path from the output back to the input, as exact-output swaps take it. */
export function encodeReversedPath(hops: readonly Hop[]): Hex {
  return encodePath(
    [...hops].reverse().map((h) => ({ ...h, tokenIn: h.tokenOut, tokenOut: h.tokenIn })),
  );
}

function hop(pool: V3Pool, tokenIn: Address): Hop {
  const tokenOut = eq(tokenIn, pool.token0) ? pool.token1 : pool.token0;
  return { pool: pool.address, fee: pool.fee, tokenIn: getAddress(tokenIn), tokenOut };
}

function deepestFirst(pools: readonly V3Pool[], n: number): V3Pool[] {
  return pools
    .filter((p) => p.liquidity > 0n)
    .sort((x, y) => (y.liquidity > x.liquidity ? 1 : y.liquidity < x.liquidity ? -1 : 0))
    .slice(0, n);
}

/**
 * Every path to quote: each pool of the pair with liquidity, and each pairing of the `LEG_POOLS`
 * deepest pools of the two legs through the wrapped native token.
 */
export function candidatePaths(
  tokenIn: Address,
  wrapped: Address,
  direct: readonly V3Pool[],
  legIn: readonly V3Pool[],
  legOut: readonly V3Pool[],
): Hop[][] {
  const paths: Hop[][] = deepestFirst(direct, direct.length).map((p) => [hop(p, tokenIn)]);
  for (const a of deepestFirst(legIn, LEG_POOLS)) {
    for (const b of deepestFirst(legOut, LEG_POOLS)) paths.push([hop(a, tokenIn), hop(b, wrapped)]);
  }
  return paths;
}

export interface PathQuote {
  hops: Hop[];
  /** amountOut for exact input, amountIn for exact output. */
  amount: bigint;
  gasEstimate: bigint;
}

/** The most output for exact input, the least input for exact output; less gas breaks a tie. */
export function bestQuote(quotes: readonly PathQuote[], exactIn: boolean): PathQuote | null {
  let best: PathQuote | null = null;
  for (const q of quotes) {
    if (q.amount <= 0n) continue;
    if (
      best === null ||
      (exactIn ? q.amount > best.amount : q.amount < best.amount) ||
      (q.amount === best.amount && q.gasEstimate < best.gasEstimate)
    ) {
      best = q;
    }
  }
  return best;
}

/** quoted × (1 − bps), rounded up: the same floor the Policy checks against. */
export function minimumOutFor(quoted: bigint, slippageBps: number): bigint {
  return (quoted * (10_000n - BigInt(slippageBps)) + 9_999n) / 10_000n;
}

/** quoted × (1 + bps), rounded down. */
export function maximumInFor(quoted: bigint, slippageBps: number): bigint {
  return (quoted * (10_000n + BigInt(slippageBps))) / 10_000n;
}

/** "[v3] 100.00% = [0.05%] 0xPool [0.3%] 0xPool", as the Trading API writes routes. */
export function routeString(hops: readonly Hop[]): string {
  return `[v3] 100.00% = ${hops.map((h) => `[${h.fee / 10_000}%] ${h.pool}`).join(" ")}`;
}

/**
 * Quote a swap through Uniswap v3 pools onchain, with QuoterV2 calls for every candidate path in
 * one multicall at one block.
 */
export async function quoteDirect(
  client: PublicClient,
  profile: ChainProfile,
  i: QuoteInput,
): Promise<DirectQuote> {
  if (!Number.isInteger(i.slippageBps) || i.slippageBps < 0 || i.slippageBps > 10_000) {
    throw new AppError("BadRequest", "slippage must be 0–10000 bps");
  }
  if (i.amount <= 0n) throw new AppError("BadRequest", "the amount must be positive");
  const a = poolToken(profile, i.tokenIn);
  const b = poolToken(profile, i.tokenOut);
  if (eq(a, b)) {
    throw new AppError("BadRequest", "wrapping or unwrapping the native token is not a swap");
  }
  const wrapped = profile.wrappedNative;
  const viaWrapped = !eq(a, wrapped) && !eq(b, wrapped);
  const blockNumber = await client.getBlockNumber();
  const [direct, legIn, legOut] = await Promise.all([
    findV3Pools(client, profile, a, b, blockNumber),
    viaWrapped ? findV3Pools(client, profile, a, wrapped, blockNumber) : [],
    viaWrapped ? findV3Pools(client, profile, wrapped, b, blockNumber) : [],
  ]);
  const paths = candidatePaths(a, wrapped, direct, legIn, legOut);
  if (paths.length === 0) {
    throw new AppError("UnavailableOnChain", "no Uniswap v3 pool with liquidity trades this pair");
  }

  const exactIn = i.type === "EXACT_INPUT";
  const quoter = profile.uniswap.v3QuoterV2;
  const results = await client.multicall({
    contracts: paths.map((hops) =>
      exactIn
        ? {
            address: quoter,
            abi: QUOTER_ABI,
            functionName: "quoteExactInput" as const,
            args: [encodePath(hops), i.amount] as const,
          }
        : {
            address: quoter,
            abi: QUOTER_ABI,
            functionName: "quoteExactOutput" as const,
            args: [encodeReversedPath(hops), i.amount] as const,
          },
    ),
    allowFailure: true,
    blockNumber,
  });
  const quotes: PathQuote[] = [];
  results.forEach((r, k) => {
    if (r.status !== "success") return;
    const [amount, , , gasEstimate] = r.result as readonly [bigint, unknown, unknown, bigint];
    quotes.push({ hops: paths[k] as Hop[], amount, gasEstimate });
  });
  const best = bestQuote(quotes, exactIn);
  if (!best) {
    throw new AppError(
      "UnavailableOnChain",
      "no Uniswap v3 route can fill this amount; try a smaller one",
    );
  }

  const amountIn = exactIn ? i.amount : best.amount;
  const amountOut = exactIn ? best.amount : i.amount;
  return {
    source: "direct",
    tradeType: i.type,
    tokenIn: getAddress(i.tokenIn),
    tokenOut: getAddress(i.tokenOut),
    amountIn,
    amountOut,
    minimumOut: exactIn ? minimumOutFor(amountOut, i.slippageBps) : amountOut,
    maximumIn: exactIn ? amountIn : maximumInFor(amountIn, i.slippageBps),
    hops: best.hops,
    routeString: routeString(best.hops),
    priceImpactPct: null,
    gasFeeUsd: null,
    gasEstimate: best.gasEstimate,
    blockNumber,
  };
}

/** True when `token` is the chain's native asset as the Trading API writes it. */
export function isNative(token: Address): boolean {
  return eq(token, NATIVE_TOKEN);
}
