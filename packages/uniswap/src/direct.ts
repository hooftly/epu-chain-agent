import {
  type Address,
  AppError,
  type ChainProfile,
  NATIVE_TOKEN,
  TxRequest,
} from "@epu-chain/shared";
import {
  BaseError,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  type Hex,
  maxUint256,
  multicall3Abi,
  type PublicClient,
  parseAbi,
  parseAbiParameters,
  TimeoutError,
  toHex,
} from "viem";
import { ERC20_APPROVE_ABI, PERMIT2_APPROVE_ABI, ROUTER_EXECUTE_ABI } from "./decode.ts";
import { findV3Pools, poolToken, type V3Pool } from "./onchain.ts";
import type { QuoteInput } from "./trading-api.ts";

// Quotes without the Trading API: the Uniswap v3 QuoterV2, over every v3 pool for the pair and
// the deepest routes through the wrapped native token.

/**
 * QuoterV2 runs each swap and reverts to report the result, so its functions are not marked view
 * onchain. They are declared view here to be called with eth_call through Multicall3; the
 * selectors are the same.
 */
export const QUOTER_ABI = parseAbi([
  "function quoteExactInput(bytes path, uint256 amountIn) view returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
  "function quoteExactOutput(bytes path, uint256 amountOut) view returns (uint256 amountIn, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);

/** The deepest pools of each leg tried for a route through the wrapped native token. */
export const LEG_POOLS = 2;

const ALLOWANCE_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const PERMIT2_ALLOWANCE_ABI = parseAbi([
  "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
]);

/** Universal Router command types this route uses. */
export const COMMAND = {
  V3_SWAP_EXACT_IN: 0x00,
  V3_SWAP_EXACT_OUT: 0x01,
  WRAP_ETH: 0x0b,
  UNWRAP_WETH: 0x0c,
} as const;
/** Universal Router recipient constants: the caller, and the router itself. */
export const MSG_SENDER = "0x0000000000000000000000000000000000000001";
export const ADDRESS_THIS = "0x0000000000000000000000000000000000000002";
/**
 * Since Universal Router 2.1 a v3 swap also takes per-hop price floors. They are left empty, as the
 * Trading API sends them: the swap's own limit and the Policy's simulation bound the result.
 */
export const V3_SWAP_PARAMS = parseAbiParameters(
  "address recipient, uint256 amount, uint256 limit, bytes path, bool payerIsUser, uint256[] minHopPriceX36",
);
export const WRAP_PARAMS = parseAbiParameters("address recipient, uint256 amountMin");
/** How long a Permit2 allowance to the router lasts, as the Trading API's permits do. */
export const PERMIT_SECONDS = 30n * 24n * 60n * 60n;
const MAX_UINT160 = (1n << 160n) - 1n;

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
  /** Each hop's pool price (sqrtPriceX96) after the swap, as the quoter reports it. */
  sqrtPricesAfter: bigint[];
  /** The route in the Trading API's format, so the UI describes both the same way. */
  routeString: string;
  /** How far the swap moves the price along its route, in percent; null for a swap too small to probe. */
  priceImpactPct: number | null;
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
  /** Each hop's pool price after the swap, in swap order. */
  sqrtPricesAfter?: readonly bigint[];
}

/** A probe quote is this fraction of the swap. */
const PROBE_DIVISOR = 1_000n;
/** Below this many base units on either side, a probe's rounding is too coarse to measure. */
const PROBE_MIN_UNITS = 10_000n;

/**
 * A swap's price impact, in percent: how much worse its rate is than a probe's along the same
 * route at a thousandth of its size. Both pay the same fees, so what is left is how far the swap
 * itself moves the price. Null when the probe is too small to measure.
 */
export function priceImpactPct(
  full: { amountIn: bigint; amountOut: bigint },
  probe: { amountIn: bigint; amountOut: bigint },
): number | null {
  if (full.amountIn <= 0n || full.amountOut <= 0n) return null;
  if (probe.amountIn < PROBE_MIN_UNITS || probe.amountOut < PROBE_MIN_UNITS) return null;
  const SCALE = 1_000_000n;
  const ratio =
    Number((full.amountOut * probe.amountIn * SCALE) / (full.amountIn * probe.amountOut)) /
    Number(SCALE);
  return Number(Math.max(0, (1 - ratio) * 100).toFixed(2));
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

/**
 * The price limits a v3 swap runs to when no limit is given (TickMath's bounds, one step in), as
 * QuoterV2 and the Universal Router both set them. A hop whose price ends at one ran out of
 * liquidity, so it used only part of its input.
 */
export const MIN_SQRT_PRICE_LIMIT = 4295128739n + 1n;
export const MAX_SQRT_PRICE_LIMIT = 1461446703485210103287273052203988822378723970342n - 1n;

/** True when a hop of an exact-input quote ran out of liquidity and filled only partly. */
export function partlyFilled(sqrtPricesAfter: readonly bigint[]): boolean {
  return sqrtPricesAfter.some((p) => p === MIN_SQRT_PRICE_LIMIT || p === MAX_SQRT_PRICE_LIMIT);
}

/** Every path was quoted and none can fill the amount. */
export const NO_ROUTE = "no Uniswap v3 route can fill this amount; try a smaller one";

/**
 * The quote call itself failed: the chain did not answer, which is not the same as no route.
 * viem's own text is left out: it can carry the RPC URL.
 */
export function quoteRpcError(e: unknown): AppError {
  const timedOut = e instanceof BaseError && e.walk((x) => x instanceof TimeoutError) !== null;
  return new AppError(
    "UpstreamError",
    timedOut
      ? "the RPC took too long to answer the onchain quote; try again"
      : "the RPC could not answer the onchain quote; try again",
  );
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
  const functionName = exactIn ? "quoteExactInput" : "quoteExactOutput";
  // Multicall3 is called directly, not through viem's multicall: a path that reverts comes back
  // as success = false, so anything thrown here is the RPC's failure, never a route's. (viem reads
  // some RPC errors, such as -32603, as reverts.)
  const quoteAll = async (asks: readonly { hops: Hop[]; amount: bigint }[]) => {
    const calls = asks.map(({ hops, amount }) => ({
      target: profile.uniswap.v3QuoterV2,
      allowFailure: true,
      callData: encodeFunctionData({
        abi: QUOTER_ABI,
        functionName,
        args: [exactIn ? encodePath(hops) : encodeReversedPath(hops), amount],
      }),
    }));
    let answers: readonly { success: boolean; returnData: Hex }[];
    try {
      const { data } = await client.call({
        to: profile.multicall3,
        data: encodeFunctionData({ abi: multicall3Abi, functionName: "aggregate3", args: [calls] }),
        blockNumber,
      });
      answers = decodeFunctionResult({
        abi: multicall3Abi,
        functionName: "aggregate3",
        data: data ?? "0x",
      });
    } catch (e) {
      throw quoteRpcError(e);
    }
    return answers.map((r) => {
      if (!r.success) return null;
      try {
        return decodeFunctionResult({ abi: QUOTER_ABI, functionName, data: r.returnData });
      } catch {
        return null; // not a quoter answer (no code at the address, say): no quote
      }
    });
  };
  const answers = await quoteAll(paths.map((hops) => ({ hops, amount: i.amount })));
  const quotes: PathQuote[] = [];
  answers.forEach((decoded, k) => {
    if (!decoded) return;
    const [amount, sqrtPricesAfter, , gasEstimate] = decoded;
    // QuoterV2 does not revert when exact input fills only partly; it quotes the part that fills.
    // A minimum set from that part would let the swap leave the rest of the input unswapped.
    // (Exact output reverts in the quoter when the full amount cannot be bought.)
    if (exactIn && partlyFilled(sqrtPricesAfter)) return;
    quotes.push({ hops: paths[k] as Hop[], amount, gasEstimate, sqrtPricesAfter });
  });
  const best = bestQuote(quotes, exactIn);
  if (!best) throw new AppError("UnavailableOnChain", NO_ROUTE);

  const amountIn = exactIn ? i.amount : best.amount;
  const amountOut = exactIn ? best.amount : i.amount;

  // The same route at a thousandth of the size, for the price impact.
  const probeAmount = i.amount / PROBE_DIVISOR;
  let impact: number | null = null;
  if (probeAmount > 0n) {
    const [probe] = await quoteAll([{ hops: best.hops, amount: probeAmount }]);
    if (probe) {
      const quoted = probe[0];
      impact = priceImpactPct(
        { amountIn, amountOut },
        exactIn
          ? { amountIn: probeAmount, amountOut: quoted }
          : { amountIn: quoted, amountOut: probeAmount },
      );
    }
  }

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
    // The quoter lists exact output's prices in path order, which runs from the output back.
    sqrtPricesAfter: exactIn
      ? [...(best.sqrtPricesAfter ?? [])]
      : [...(best.sqrtPricesAfter ?? [])].reverse(),
    routeString: routeString(best.hops),
    priceImpactPct: impact,
    gasFeeUsd: null,
    gasEstimate: best.gasEstimate,
    blockNumber,
  };
}

/** True when `token` is the chain's native asset as the Trading API writes it. */
export function isNative(token: Address): boolean {
  return eq(token, NATIVE_TOKEN);
}

function tx(profile: ChainProfile, from: Address, to: Address, data: Hex, value = 0n): TxRequest {
  return TxRequest.parse({ to, from, data, value, chainId: profile.chainId });
}

/**
 * The approvals an ERC-20 input needs before the router can take `amount` through Permit2, read
 * from the chain: a reset to zero when an allowance to Permit2 is set but too small (USDT and
 * similar tokens refuse to change a non-zero allowance), an unlimited approval of Permit2 as the
 * Trading API's check_approval gives, and a Permit2 allowance to the router for exactly `amount`
 * when the current one is smaller or ends before the router deadline. `spender` replaces the
 * router, as the v4 PositionManager does when it takes a position's tokens through Permit2.
 */
export async function directApprovals(
  client: PublicClient,
  profile: ChainProfile,
  i: {
    account: Address;
    token: Address;
    amount: bigint;
    deadline: bigint;
    now: bigint;
    spender?: Address;
  },
): Promise<TxRequest[]> {
  if (isNative(i.token)) return [];
  if (i.amount > MAX_UINT160)
    throw new AppError("BadRequest", "the amount is too large for Permit2");
  const permit2 = profile.uniswap.permit2;
  const router = i.spender ?? profile.uniswap.universalRouter.address;
  const [toPermit2, [permitted, expiration]] = await Promise.all([
    client.readContract({
      address: i.token,
      abi: ALLOWANCE_ABI,
      functionName: "allowance",
      args: [i.account, permit2],
    }),
    client.readContract({
      address: permit2,
      abi: PERMIT2_ALLOWANCE_ABI,
      functionName: "allowance",
      args: [i.account, i.token, router],
    }),
  ]);
  const approve = (amount: bigint) =>
    encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: "approve",
      args: [permit2, amount],
    });
  const steps: TxRequest[] = [];
  if (toPermit2 < i.amount) {
    if (toPermit2 > 0n) steps.push(tx(profile, i.account, i.token, approve(0n)));
    steps.push(tx(profile, i.account, i.token, approve(maxUint256)));
  }
  if (permitted < i.amount || BigInt(expiration) <= i.deadline) {
    const data = encodeFunctionData({
      abi: PERMIT2_APPROVE_ABI,
      functionName: "approve",
      args: [i.token, router, i.amount, Number(i.now + PERMIT_SECONDS)],
    });
    steps.push(tx(profile, i.account, permit2, data));
  }
  return steps;
}

/**
 * One Universal Router `execute` for the quote, paying the output to the account. ETH in is
 * wrapped by the router; ETH out is unwrapped by it; an exact-output swap from ETH refunds what
 * it did not use. An exact-input swap that leaves WETH in the router (ETH in, or a route through
 * WETH) ends by returning any left there, in case a hop fills only partly within the slippage
 * allowed. See the table in docs/design.md.
 */
export function buildDirectSwap(
  profile: ChainProfile,
  q: DirectQuote,
  i: { account: Address; deadline: bigint },
): TxRequest {
  const ethIn = isNative(q.tokenIn);
  const ethOut = isNative(q.tokenOut);
  const exactIn = q.tradeType === "EXACT_INPUT";
  const commands: number[] = [];
  const inputs: Hex[] = [];
  let value = 0n;
  if (ethIn) {
    value = exactIn ? q.amountIn : q.maximumIn;
    commands.push(COMMAND.WRAP_ETH);
    inputs.push(encodeAbiParameters(WRAP_PARAMS, [ADDRESS_THIS, value]));
  }
  const recipient = ethOut ? ADDRESS_THIS : MSG_SENDER;
  commands.push(exactIn ? COMMAND.V3_SWAP_EXACT_IN : COMMAND.V3_SWAP_EXACT_OUT);
  inputs.push(
    encodeAbiParameters(
      V3_SWAP_PARAMS,
      exactIn
        ? [recipient, q.amountIn, q.minimumOut, encodePath(q.hops), !ethIn, []]
        : [recipient, q.amountOut, q.maximumIn, encodeReversedPath(q.hops), !ethIn, []],
    ),
  );
  if (ethOut) {
    commands.push(COMMAND.UNWRAP_WETH);
    inputs.push(
      encodeAbiParameters(WRAP_PARAMS, [MSG_SENDER, exactIn ? q.minimumOut : q.amountOut]),
    );
  } else if (ethIn || (exactIn && q.hops.length > 1)) {
    commands.push(COMMAND.UNWRAP_WETH);
    inputs.push(encodeAbiParameters(WRAP_PARAMS, [MSG_SENDER, 0n]));
  }
  const data = encodeFunctionData({
    abi: ROUTER_EXECUTE_ABI,
    functionName: "execute",
    args: [toHex(Uint8Array.from(commands)), inputs, i.deadline],
  });
  return tx(profile, i.account, profile.uniswap.universalRouter.address, data, value);
}
