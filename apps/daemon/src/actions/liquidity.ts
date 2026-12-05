import {
  type ActionOf,
  type Address,
  AppError,
  type ChainProfile,
  type LiquiditySummary,
  NATIVE_TOKEN,
  type RebalanceDetail,
  sameAddress,
  type TokenInfo,
  type TxRequest,
} from "@epu-chain/shared";
import {
  amountsForLiquidity,
  buildDirectSwap,
  decodeStep,
  deepestByReserves,
  directApprovals,
  ERC20_BALANCE_ABI,
  findV3Pools,
  findV4Pools,
  liquidityForAmounts,
  MAX_UINT128,
  maxAmountsForLiquidity,
  minAmountsForDesired,
  minAmountsForLiquidity,
  nearestUsableTick,
  type PoolKey,
  type Position,
  poolToken,
  priceFromSqrt,
  quoteDirect,
  sqrtPriceBounds,
  sqrtRatioAtTick,
  TICK_SPACINGS,
  tickAtSqrtRatio,
  tickBounds,
  usdPrice,
  v3Approvals,
  v3IncreaseData,
  v3MintData,
  v3Positions,
  v3RemoveData,
  v4IncreaseData,
  v4MintData,
  v4Positions,
  v4RemoveData,
} from "@epu-chain/uniswap";
import { formatUnits, type Hex, type PublicClient, parseAbi, zeroAddress } from "viem";
import type { App } from "../app.ts";
import { quoteIsToken0, rangePrices, token } from "../mcp/positions.ts";
import { feeEstimate, poolsActivity } from "./activity.ts";
import {
  accountOnActiveChain,
  finishAction,
  marketQuote,
  newActionId,
  newActionTiming,
  OWNER_OF_ABI,
  parseAmount,
  refuseHighImpact,
  txStep,
} from "./prepare.ts";
import { resolveToken } from "./tokens.ts";

/** Position manager deadline, as for a direct swap. */
const DEADLINE_S = 30n * 60n;

const SLOT0_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)",
]);
const POOL_LIQUIDITY_ABI = parseAbi(["function liquidity() view returns (uint128)"]);
const STATE_VIEW_LIQUIDITY_ABI = parseAbi([
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
]);

/** The pool an action uses, with its tokens in pool order and its price when read. */
export interface PoolState {
  version: "v3" | "v4";
  manager: Address;
  key: PoolKey;
  decimals0: number;
  decimals1: number;
  sqrtPriceX96: bigint;
  tick: number;
  /** The pool's liquidity at the current price. */
  liquidity: bigint;
  /** The v3 pool's address, or the v4 pool's ID. */
  id?: Hex;
}

/** A range: prices of tokenA in tokenB, a percentage either side of the current price, or full. */
export type RangeRequest = { min: number; max: number } | { percent: number } | "full";

export interface OpenRequest {
  tokenA: string;
  tokenB: string;
  version: "v3" | "v4";
  /** Fee tier in percent: 0.01, 0.05, 0.3 or 1. Defaults to the pair's deepest pool. */
  feePct?: number;
  range: RangeRequest;
  /** Human amounts of tokenA and tokenB. At least one; the other is worked out from the range. */
  amountA?: string;
  amountB?: string;
}

const deadline = () => BigInt(Math.floor(Date.now() / 1000)) + DEADLINE_S;

/** The pool to open a position in: by fee tier when given, else the pair's deepest. */
async function openPool(
  client: PublicClient,
  profile: ChainProfile,
  a: TokenInfo,
  b: TokenInfo,
  req: OpenRequest,
): Promise<PoolState> {
  const fee = req.feePct === undefined ? null : Math.round(req.feePct * 10_000);
  const tier = fee === null ? "" : ` with a ${req.feePct}% fee`;
  if (req.version === "v3") {
    const [ta, tb] = [poolToken(profile, a.address), poolToken(profile, b.address)];
    if (sameAddress(ta, tb)) throw new AppError("BadRequest", "a pool needs two different tokens");
    const pools = await findV3Pools(client, profile, ta, tb);
    const pool =
      fee === null ? await deepestByReserves(client, pools) : pools.find((p) => p.fee === fee);
    if (!pool) throw new AppError("BadRequest", `no v3 ${a.symbol}/${b.symbol} pool${tier}`);
    const [sqrtPriceX96, tick] = await client.readContract({
      address: pool.address,
      abi: SLOT0_ABI,
      functionName: "slot0",
    });
    const tickSpacing = TICK_SPACINGS[pool.fee];
    if (sqrtPriceX96 === 0n || !tickSpacing)
      throw new AppError("BadRequest", `the v3 ${a.symbol}/${b.symbol} pool${tier} is not usable`);
    return {
      version: "v3",
      manager: profile.uniswap.v3PositionManager,
      key: {
        currency0: pool.token0,
        currency1: pool.token1,
        fee: pool.fee,
        tickSpacing,
        hooks: zeroAddress,
      },
      decimals0: pool.decimals0,
      decimals1: pool.decimals1,
      sqrtPriceX96,
      tick,
      liquidity: pool.liquidity,
      id: pool.address,
    };
  }
  const manager = profile.uniswap.v4PositionManager;
  if (!manager) throw new AppError("BadRequest", `${profile.name} has no v4 PositionManager`);
  const pools = await findV4Pools(client, profile, a.address, b.address);
  const pool =
    fee === null
      ? pools.reduce<(typeof pools)[number] | null>(
          (best, p) => (!best || p.liquidity > best.liquidity ? p : best),
          null,
        )
      : pools.find((p) => p.key.fee === fee);
  if (!pool) {
    throw new AppError(
      "BadRequest",
      `no v4 ${a.symbol}/${b.symbol} pool without hooks${tier}. On v4, ETH and WETH pools are different pools`,
    );
  }
  return {
    version: "v4",
    manager,
    key: pool.key,
    decimals0: pool.decimals0,
    decimals1: pool.decimals1,
    sqrtPriceX96: pool.sqrtPriceX96,
    tick: pool.tick,
    liquidity: pool.liquidity,
    id: pool.id,
  };
}

/** The address a token has in the pool: on v3 the native asset is its wrapped token. */
const inPool = (profile: ChainProfile, pool: PoolState, t: Address) =>
  pool.version === "v3" ? poolToken(profile, t) : t;

/**
 * Ticks for a requested range, on the pool's spacing, lower below upper. A percentage range is
 * rounded outward, so it always holds the current price; explicit prices are rounded to the
 * nearest usable tick.
 */
export function rangeTicks(
  range: RangeRequest,
  pool: Pick<PoolState, "key" | "tick" | "decimals0" | "decimals1">,
  aIsToken0: boolean,
): { tickLower: number; tickUpper: number } {
  const spacing = pool.key.tickSpacing;
  const bounds = tickBounds(spacing);
  if (range === "full") return { tickLower: bounds.min, tickUpper: bounds.max };
  const LOG = Math.log(1.0001);
  let lo: number;
  let hi: number;
  if ("percent" in range) {
    if (!(range.percent > 0 && range.percent < 100))
      throw new AppError("BadRequest", "a range percentage must be between 0 and 100");
    lo = pool.tick + Math.log(1 - range.percent / 100) / LOG;
    hi = pool.tick + Math.log(1 + range.percent / 100) / LOG;
  } else {
    if (!(range.min > 0 && range.max > 0) || range.min === range.max)
      throw new AppError("BadRequest", "give two different positive prices for the range");
    // A price of tokenA in tokenB, as the pool's tick: token1 per token0 in base units.
    const toTick = (price: number) =>
      Math.log((aIsToken0 ? price : 1 / price) * 10 ** (pool.decimals1 - pool.decimals0)) / LOG;
    const [t1, t2] = [toTick(range.min), toTick(range.max)];
    lo = Math.min(t1, t2);
    hi = Math.max(t1, t2);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi))
    throw new AppError("BadRequest", "the range is outside what a pool can hold");
  const outward = "percent" in range;
  let tickLower = outward
    ? Math.max(bounds.min, Math.floor(lo / spacing) * spacing)
    : nearestUsableTick(Math.floor(lo), spacing);
  let tickUpper = outward
    ? Math.min(bounds.max, Math.ceil(hi / spacing) * spacing)
    : nearestUsableTick(Math.ceil(hi), spacing);
  if (tickLower >= tickUpper) {
    if (tickLower + spacing <= bounds.max) tickUpper = tickLower + spacing;
    else tickLower = tickUpper - spacing;
  }
  return { tickLower, tickUpper };
}

/** The market price a deposit's pool was checked against, in token1 per token0. */
export interface MarketCheck {
  /** The market price: the middle of the best prices to sell and to buy token0. */
  mid: number;
  /** The band the pool's price must be in: the market price less and plus the tolerance. */
  low: number;
  high: number;
  /** The pool's price. */
  price: number;
  source: "tradingApi" | "direct";
  /** The pool's fee plus the slippage limit, as a fraction. */
  tolerance: number;
  /** Whether the pool's price is within the band. */
  ok: boolean;
}

/**
 * Check a deposit's pool against the market (Req 24.7). The market is quoted both ways for the
 * deposit's whole value, from the source a swap would use, and its price is the middle of the best
 * price selling token0 fetches and the best price buying it costs. The pool's price must be within
 * the pool's fee plus the Policy's slippage limit of it: a pool sits off the market by about its
 * fee before arbitrage pays, and a deposit may be off by no more than a swap may slip. A pool
 * further off is stale or pushed, and a deposit there would be traded against at the wrong price.
 *
 * The middle, rather than requiring the pool between the two quotes, keeps a thin pool that lags
 * the market from failing every deposit: it offers a better price one way for a small amount, so
 * the quotes can cross. A pool pushed off price pulls one quote with it, so the middle moves half
 * as far as the pool; a push of up to twice the tolerance can pass, and the Autopilot deposit
 * limit bounds what that can cost. Quoting the whole value means a push must be at least that
 * large to carry the quote.
 */
export async function quoteMarket(
  app: App,
  client: PublicClient,
  profile: ChainProfile,
  account: Address,
  pool: PoolState,
  expected: { amount0: bigint; amount1: bigint },
  names: Labels,
): Promise<MarketCheck> {
  const [d0, d1] = [pool.decimals0, pool.decimals1];
  const price = priceFromSqrt(pool.sqrtPriceX96, d0, d1);
  const e0 = Number(expected.amount0) / 10 ** d0;
  const e1 = Number(expected.amount1) / 10 ** d1;
  const raw = (x: number, d: number) => {
    const v = BigInt(Math.floor(x * 10 ** d));
    return v > 0n ? v : 1n;
  };
  const sell0 = raw(e0 + e1 / price, d0);
  const sell1 = raw(e1 + e0 * price, d1);
  const pair = `${names.t0.symbol}/${names.t1.symbol}`;
  let quotes: Awaited<ReturnType<typeof marketQuote>>[];
  try {
    quotes = await Promise.all([
      marketQuote(app, client, profile, account, pool.key.currency0, pool.key.currency1, sell0),
      marketQuote(app, client, profile, account, pool.key.currency1, pool.key.currency0, sell1),
    ]);
  } catch (e) {
    throw new AppError(
      "UnavailableOnChain",
      `the app could not quote ${pair} to check this pool's price against the market, so it will not add liquidity now: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const [q01, q10] = quotes as [(typeof quotes)[number], (typeof quotes)[number]];
  const bid = Number(q01.amountOut) / 10 ** d1 / (Number(sell0) / 10 ** d0);
  const ask = Number(sell1) / 10 ** d1 / (Number(q10.amountOut) / 10 ** d0);
  const tolerance = pool.key.fee / 1_000_000 + app.policy().maxSlippageBps / 10_000;
  const mid = Math.sqrt(bid * ask);
  const [low, high] = [mid * (1 - tolerance), mid * (1 + tolerance)];
  const ok =
    q01.amountOut > 0n &&
    q10.amountOut > 0n &&
    Number.isFinite(low) &&
    Number.isFinite(high) &&
    low <= price &&
    price <= high;
  return { mid, low, high, price, source: q01.source, tolerance, ok };
}

/** How far a pool's price is from the market's, in percent. */
const offPct = (m: MarketCheck) => Math.abs(m.price / m.mid - 1) * 100;

/** `quoteMarket`, refusing a pool outside the band. */
export async function checkMarket(
  app: App,
  client: PublicClient,
  profile: ChainProfile,
  account: Address,
  pool: PoolState,
  expected: { amount0: bigint; amount1: bigint },
  names: Labels,
): Promise<MarketCheck> {
  const check = await quoteMarket(app, client, profile, account, pool, expected, names);
  if (check.ok) return check;
  const flip = quoteIsToken0(profile, names.t0, names.t1);
  const [base, quote] = flip
    ? [names.t1.symbol, names.t0.symbol]
    : [names.t0.symbol, names.t1.symbol];
  const shown = orient(check, flip);
  const by = check.source === "tradingApi" ? "the Trading API" : "the direct route";
  const off = offPct(shown);
  throw new AppError(
    "BadRequest",
    `this pool's price, ${sig(shown.price)} ${quote} per ${base}, is ${Number.isFinite(off) ? off.toFixed(2) : "?"}% from the market's ${sig(shown.mid)} (quoted by ${by}), more than the ${(check.tolerance * 100).toFixed(2)}% its fee and the slippage limit allow. The pool is stale or pushed off price, so the app will not add liquidity to it now`,
  );
}

/** A market check in the display orientation: quote per base. */
function orient(m: MarketCheck, flip: boolean): MarketCheck {
  return flip ? { ...m, mid: 1 / m.mid, low: 1 / m.high, high: 1 / m.low, price: 1 / m.price } : m;
}

const sig = (x: number) => Number(x.toPrecision(6));

/** A deposit's share of the pool's liquidity at the current price, in percent; null out of range. */
function poolShare(pool: PoolState, tickLower: number, tickUpper: number, liquidity: bigint) {
  if (!(tickLower <= pool.tick && pool.tick < tickUpper) || liquidity === 0n) return null;
  const share = (Number(liquidity) / Number(pool.liquidity + liquidity)) * 100;
  return Number(share.toPrecision(3));
}

/** What the account holds of a pool currency: the native asset or an ERC-20. */
function holding(client: PublicClient, account: Address, currency: Address): Promise<bigint> {
  return sameAddress(currency, NATIVE_TOKEN)
    ? client.getBalance({ address: account })
    : client.readContract({
        address: currency,
        abi: ERC20_BALANCE_ABI,
        functionName: "balanceOf",
        args: [account],
      });
}

/** Refuse when the account holds less than `need` of a token. */
async function requireBalance(
  client: PublicClient,
  profile: ChainProfile,
  account: Address,
  t: { address: Address; symbol: string; decimals: number },
  need: bigint,
) {
  if (need === 0n) return;
  const held = await holding(client, account, t.address);
  if (held >= need) return;
  const wrap = sameAddress(t.address, profile.wrappedNative)
    ? " The v3 position manager takes WETH, not ETH: wrap some first with prepare_wrap."
    : "";
  throw new AppError(
    "BadRequest",
    `this needs up to ${formatUnits(need, t.decimals)} ${t.symbol} and the account holds ${formatUnits(held, t.decimals)}.${wrap}`,
  );
}

/** Refuse a deposit the account cannot pay at its maximums. */
async function requireDepositBalances(
  client: PublicClient,
  profile: ChainProfile,
  account: Address,
  pool: PoolState,
  names: Labels,
  max: { amount0: bigint; amount1: bigint },
) {
  await requireBalance(
    client,
    profile,
    account,
    { ...names.t0, address: pool.key.currency0 },
    max.amount0,
  );
  await requireBalance(
    client,
    profile,
    account,
    { ...names.t1, address: pool.key.currency1 },
    max.amount1,
  );
}

/** The call minting a position over the range, sized as `size`, owned by and paid from the account. */
function mintStep(
  profile: ChainProfile,
  account: Address,
  pool: PoolState,
  tickLower: number,
  tickUpper: number,
  size: ReturnType<typeof sizeDeposit>,
): TxRequest {
  if (pool.version === "v3") {
    return txStep(
      profile,
      account,
      pool.manager,
      v3MintData({
        token0: pool.key.currency0,
        token1: pool.key.currency1,
        fee: pool.key.fee,
        tickLower,
        tickUpper,
        amount0Desired: size.max.amount0,
        amount1Desired: size.max.amount1,
        amount0Min: size.min.amount0,
        amount1Min: size.min.amount1,
        recipient: account,
        deadline: deadline(),
      }),
    );
  }
  const { data, value } = v4MintData({
    key: pool.key,
    tickLower,
    tickUpper,
    liquidity: size.liquidity,
    amount0Max: size.max.amount0,
    amount1Max: size.max.amount1,
    owner: account,
    deadline: deadline(),
  });
  return txStep(profile, account, pool.manager, data, value);
}

/**
 * Size a deposit into a range from the amounts given (null for one worked out from the range).
 * v3 is given desired amounts and minimums, and deposits what they buy at the price it lands at.
 * v4 fixes the liquidity in advance, with maximums that hold anywhere in the Policy's slippage
 * band. By default that liquidity is what the amounts buy at the current price, so the maximums
 * can be above them; `within` instead keeps the maximums within the amounts given.
 */
export function sizeDeposit(
  pool: PoolState,
  tickLower: number,
  tickUpper: number,
  given0: bigint | null,
  given1: bigint | null,
  bps: number,
  symbols: [string, string],
  within = false,
) {
  const [sa, sb] = [sqrtRatioAtTick(tickLower), sqrtRatioAtTick(tickUpper)];
  const P = pool.sqrtPriceX96;
  const HUGE = 1n << 100n;
  const g0 = given0 ?? HUGE;
  const g1 = given1 ?? HUGE;
  let liquidity: bigint;
  if (pool.version === "v4" && within) {
    // The most liquidity whose maximums at either slippage bound stay within the amounts given.
    const { low, high } = sqrtPriceBounds(P, bps);
    const less = (x: bigint, given: bigint | null) => (given === null ? x : x > 1n ? x - 1n : 0n);
    liquidity = [low, P, high]
      .map((p) => liquidityForAmounts(p, sa, sb, less(g0, given0), less(g1, given1)))
      // biome-ignore lint/complexity/useMathMinMax: bigints, which Math.min does not take
      .reduce((m, x) => (x < m ? x : m));
  } else {
    liquidity = liquidityForAmounts(P, sa, sb, g0, g1);
  }
  const expected = amountsForLiquidity(P, sa, sb, liquidity);
  if (given0 !== null && given1 === null && expected.amount0 === 0n && liquidity > 0n)
    throw new AppError(
      "BadRequest",
      `at the current price this range holds only ${symbols[1]}; give an amount of ${symbols[1]}`,
    );
  if (given1 !== null && given0 === null && expected.amount1 === 0n && liquidity > 0n)
    throw new AppError(
      "BadRequest",
      `at the current price this range holds only ${symbols[0]}; give an amount of ${symbols[0]}`,
    );
  if (liquidity === 0n || (expected.amount0 === 0n && expected.amount1 === 0n)) {
    const only = P <= sa ? symbols[0] : P >= sb ? symbols[1] : null;
    throw new AppError(
      "BadRequest",
      only
        ? `at the current price this range holds only ${only}; give an amount of ${only}`
        : "the amounts are too small for this range",
    );
  }
  if (pool.version === "v4") {
    const max = maxAmountsForLiquidity(P, sa, sb, liquidity, bps);
    if (max.amount0 > MAX_UINT128 || max.amount1 > MAX_UINT128)
      throw new AppError("BadRequest", "the amounts are too large");
    return {
      liquidity,
      expected,
      max,
      min: { amount0: 0n, amount1: 0n },
    };
  }
  // A range wholly above the price takes only token0, and one wholly below only token1. The other
  // amount is not offered, so it is neither approved nor counted as at risk.
  const desired = {
    amount0: P >= sb ? 0n : (given0 ?? (expected.amount0 > 0n ? expected.amount0 + 1n : 0n)),
    amount1: P <= sa ? 0n : (given1 ?? (expected.amount1 > 0n ? expected.amount1 + 1n : 0n)),
  };
  return {
    liquidity,
    expected,
    max: desired,
    min: minAmountsForDesired(P, sa, sb, desired.amount0, desired.amount1, bps),
  };
}

/**
 * Size an opening or addition for what the account holds. On v4 the deposit takes the amounts
 * given at the current price, as on v3, when the account can also pay the maximums the slippage
 * band adds. When it cannot, the maximums stay within the amounts given instead.
 */
async function sizeForAccount(
  client: PublicClient,
  account: Address,
  pool: PoolState,
  tickLower: number,
  tickUpper: number,
  given0: bigint | null,
  given1: bigint | null,
  bps: number,
  symbols: [string, string],
) {
  const size = sizeDeposit(pool, tickLower, tickUpper, given0, given1, bps, symbols);
  if (pool.version !== "v4") return size;
  const [held0, held1] = await Promise.all([
    holding(client, account, pool.key.currency0),
    holding(client, account, pool.key.currency1),
  ]);
  if (size.max.amount0 <= held0 && size.max.amount1 <= held1) return size;
  return sizeDeposit(pool, tickLower, tickUpper, given0, given1, bps, symbols, true);
}

/** The approvals a deposit needs: ERC-20 to the v3 position manager, or through Permit2 on v4. */
async function depositApprovals(
  client: PublicClient,
  profile: ChainProfile,
  account: Address,
  pool: PoolState,
  max: { amount0: bigint; amount1: bigint },
): Promise<TxRequest[]> {
  const out: TxRequest[] = [];
  const now = BigInt(Math.floor(Date.now() / 1000));
  for (const [currency, amount] of [
    [pool.key.currency0, max.amount0],
    [pool.key.currency1, max.amount1],
  ] as const) {
    if (amount === 0n || sameAddress(currency, NATIVE_TOKEN)) continue;
    out.push(
      ...(pool.version === "v3"
        ? await v3Approvals(client, profile, { account, token: currency, amount })
        : await directApprovals(client, profile, {
            account,
            token: currency,
            amount,
            deadline: deadline(),
            now,
            spender: pool.manager,
          })),
    );
  }
  return out;
}

type Labels = { t0: TokenInfo; t1: TokenInfo };

async function labels(
  client: PublicClient,
  profile: ChainProfile,
  pool: PoolState,
): Promise<Labels> {
  const [t0, t1] = await Promise.all([
    token(client, profile, pool.key.currency0),
    token(client, profile, pool.key.currency1),
  ]);
  return { t0: t0 as TokenInfo, t1: t1 as TokenInfo };
}

function summaryOf(
  profile: ChainProfile,
  pool: PoolState,
  { t0, t1 }: Labels,
  s: Omit<
    LiquiditySummary,
    | "version"
    | "manager"
    | "token0"
    | "token1"
    | "symbol0"
    | "symbol1"
    | "decimals0"
    | "decimals1"
    | "fee"
    | "tickSpacing"
    | "tick"
    | "base"
    | "quote"
    | "priceLower"
    | "priceUpper"
    | "price"
    | "market"
    | "rebalance"
  > & { rebalance?: RebalanceDetail | null },
  market: MarketCheck | null = null,
): LiquiditySummary {
  const r = rangePrices(profile, t0, t1, { ...s, ...pool });
  const m = market && orient(market, r.flip);
  return {
    ...s,
    rebalance: s.rebalance ?? null,
    market: m && { price: sig(m.mid), low: sig(m.low), high: sig(m.high), source: m.source },
    version: pool.version,
    manager: pool.manager,
    token0: pool.key.currency0,
    token1: pool.key.currency1,
    symbol0: t0.symbol,
    symbol1: t1.symbol,
    decimals0: pool.decimals0,
    decimals1: pool.decimals1,
    fee: pool.key.fee,
    tickSpacing: pool.key.tickSpacing,
    tick: pool.tick,
    base: r.base,
    quote: r.quote,
    priceLower: r.priceLower,
    priceUpper: r.priceUpper,
    price: r.price,
  };
}

async function draftOf(
  app: App,
  sessionId: string | null,
  account: Address,
  profile: ChainProfile,
  summary: LiquiditySummary,
  steps: TxRequest[],
): Promise<ActionOf<"liquidity">> {
  return finishAction(app, {
    id: newActionId(),
    sessionId,
    profileId: profile.id,
    account,
    kind: "liquidity" as const,
    summary,
    steps,
    decoded: steps.map((s) => decodeStep(profile, s)),
    quote: null,
    ...newActionTiming(),
  });
}

/** A new position as asked: its pool, range and deposit, before any check or transaction. */
async function planOpen(app: App, req: OpenRequest) {
  const { account, client, profile } = await accountOnActiveChain(app);
  if (req.amountA === undefined && req.amountB === undefined)
    throw new AppError("BadRequest", "give an amount of at least one of the two tokens");
  const [a, b] = await Promise.all([
    resolveToken(client, profile, req.tokenA),
    resolveToken(client, profile, req.tokenB),
  ]);
  const pool = await openPool(client, profile, a, b, req);
  const aIs0 = sameAddress(inPool(profile, pool, a.address), pool.key.currency0);
  const { tickLower, tickUpper } = rangeTicks(req.range, pool, aIs0);
  const amountA = req.amountA === undefined ? null : parseAmount(req.amountA, a.decimals);
  const amountB = req.amountB === undefined ? null : parseAmount(req.amountB, b.decimals);
  const names = await labels(client, profile, pool);
  const symbols: [string, string] = [names.t0.symbol, names.t1.symbol];
  const bps = app.policy().maxSlippageBps;
  const size = await sizeForAccount(
    client,
    account,
    pool,
    tickLower,
    tickUpper,
    aIs0 ? amountA : amountB,
    aIs0 ? amountB : amountA,
    bps,
    symbols,
  );
  return { account, client, profile, pool, names, tickLower, tickUpper, size };
}

/**
 * Open a position (Req 24.5): resolve the pool, size the deposit, check the pool against the
 * market, then build it.
 */
export async function prepareOpen(
  app: App,
  req: OpenRequest,
  sessionId: string | null,
): Promise<ActionOf<"liquidity">> {
  const { account, client, profile, pool, names, tickLower, tickUpper, size } = await planOpen(
    app,
    req,
  );
  const market = await checkMarket(app, client, profile, account, pool, size.expected, names);
  await requireDepositBalances(client, profile, account, pool, names, size.max);

  const steps = await depositApprovals(client, profile, account, pool, size.max);
  steps.push(mintStep(profile, account, pool, tickLower, tickUpper, size));
  const summary = summaryOf(
    profile,
    pool,
    names,
    {
      op: "open",
      tokenId: null,
      tickLower,
      tickUpper,
      liquidity: size.liquidity,
      amount0: size.expected.amount0,
      amount1: size.expected.amount1,
      amount0Max: size.max.amount0,
      amount1Max: size.max.amount1,
      amount0Min: size.min.amount0,
      amount1Min: size.min.amount1,
      fees0: 0n,
      fees1: 0n,
      percent: null,
      poolShare: poolShare(pool, tickLower, tickUpper, size.liquidity),
    },
    market,
  );
  return draftOf(app, sessionId, account, profile, summary, steps);
}

/**
 * A pool checked as opening a position in it would be, without preparing anything: its price
 * against the market for a deposit of the size asked, the band it must be in, its reserves (v3;
 * v4 pools share one contract) and liquidity at the current price, and the deposit's range,
 * amounts and share of the pool. Prices are quote per base, as on the approval card.
 */
export async function checkPool(app: App, req: OpenRequest) {
  const { account, client, profile, pool, names, tickLower, tickUpper, size } = await planOpen(
    app,
    req,
  );
  const m = await quoteMarket(app, client, profile, account, pool, size.expected, names);
  const r = rangePrices(profile, names.t0, names.t1, { tickLower, tickUpper, ...pool });
  const shown = orient(m, r.flip);
  const tokens = [
    { symbol: names.t0.symbol, address: pool.key.currency0, decimals: pool.decimals0 },
    { symbol: names.t1.symbol, address: pool.key.currency1, decimals: pool.decimals1 },
  ];
  const reserves =
    pool.version === "v3" && pool.id
      ? await Promise.all(
          tokens.map(async (t) => ({
            symbol: t.symbol,
            amount: formatUnits(
              await client.readContract({
                address: t.address,
                abi: ERC20_BALANCE_ABI,
                functionName: "balanceOf",
                args: [pool.id as Address],
              }),
              t.decimals,
            ),
          })),
        )
      : null;
  const expected = [size.expected.amount0, size.expected.amount1];
  const poolSharePct = poolShare(pool, tickLower, tickUpper, size.liquidity);
  const [[last24h], prices] = await Promise.all([
    pool.id
      ? poolsActivity(client, profile, [
          {
            version: pool.version,
            id: pool.id,
            fee: pool.key.fee,
            token0: pool.key.currency0,
            token1: pool.key.currency1,
            decimals0: pool.decimals0,
            decimals1: pool.decimals1,
          },
        ])
      : [null],
    Promise.all(tokens.map((t) => usdPrice(client, profile, t.address).catch(() => null))),
  ]);
  const depositUsd = prices.every((p) => p)
    ? tokens.reduce(
        (sum, t, i) =>
          sum + Number(formatUnits(expected[i] as bigint, t.decimals)) * (prices[i]?.price ?? 0),
        0,
      )
    : null;
  return {
    pool: {
      pair: `${r.base}/${r.quote}`,
      version: pool.version,
      feePct: pool.key.fee / 10_000,
      tickSpacing: pool.key.tickSpacing,
      id: pool.id ?? null,
    },
    base: r.base,
    quote: r.quote,
    price: sig(shown.price),
    market: {
      price: sig(shown.mid),
      low: sig(shown.low),
      high: sig(shown.high),
      source: m.source,
    },
    withinMarket: m.ok,
    offMarketPct: Number(offPct(shown).toFixed(3)),
    tolerancePct: Number((m.tolerance * 100).toFixed(3)),
    reserves,
    liquidity: pool.liquidity.toString(),
    deposit: {
      priceLower: r.priceLower,
      priceUpper: r.priceUpper,
      inRange: tickLower <= pool.tick && pool.tick < tickUpper,
      amounts: tokens.map((t, i) => ({
        symbol: t.symbol,
        amount: formatUnits(expected[i] as bigint, t.decimals),
      })),
      poolSharePct,
      valueUsd: depositUsd === null ? null : Math.round(depositUsd * 100) / 100,
      // What the deposit might earn: its share of what the pool's LPs kept over the last day.
      fees: feeEstimate(last24h ?? null, poolSharePct, depositUsd),
    },
    last24h: last24h ?? null,
    feesNote:
      "deposit.fees is the deposit's share of last24h.lpFeesUsd, what the pool's liquidity providers kept after any protocol fee. It assumes the price stays in the range and the pool trades and holds liquidity as it did over last24h. It is an estimate, not a promise.",
    note: m.ok
      ? "The pool's price is within the market band, so a deposit of this size may be prepared now."
      : "The pool's price is outside the market band, so prepare_open_position and prepare_add_liquidity would be refused for this pool now. Another fee tier may be closer to the market.",
  };
}

/**
 * A position the account owns and that still holds liquidity or fees, in a pool without hooks.
 * Anything else is refused by name.
 */
export async function ownedPosition(app: App, version: "v3" | "v4", id: bigint): Promise<Position> {
  const { account, client, profile } = await accountOnActiveChain(app);
  let p: Position | undefined;
  if (version === "v3") {
    const owner = await client
      .readContract({
        address: profile.uniswap.v3PositionManager,
        abi: OWNER_OF_ABI,
        functionName: "ownerOf",
        args: [id],
      })
      .catch(() => null);
    if (!owner || !sameAddress(owner, account))
      throw new AppError("BadRequest", `this account does not own v3 position #${id}`);
    p = (await v3Positions(client, profile, account, { ids: [id] })).positions[0];
  } else {
    const r = await v4Positions(client, profile, account, [id]);
    if (r.notOwned.length)
      throw new AppError("BadRequest", `this account does not own v4 position #${id}`);
    p = r.positions[0];
  }
  if (!p)
    throw new AppError(
      "BadRequest",
      `${version} position #${id} is closed: it holds no liquidity or fees`,
    );
  if (p.hooks && BigInt(p.hooks) !== 0n) {
    throw new AppError(
      "BadRequest",
      `v4 position #${id} is in a pool with hooks; the app lists it but does not change it`,
    );
  }
  return p;
}

/** The pool a position is in, with its liquidity at the current price. */
async function positionPool(
  client: PublicClient,
  profile: ChainProfile,
  p: Position,
): Promise<PoolState> {
  const manager =
    p.version === "v3"
      ? profile.uniswap.v3PositionManager
      : (profile.uniswap.v4PositionManager as Address);
  const liquidity =
    p.version === "v3"
      ? await client.readContract({
          address: p.pool as Address,
          abi: POOL_LIQUIDITY_ABI,
          functionName: "liquidity",
        })
      : await client.readContract({
          address: profile.uniswap.v4StateView as Address,
          abi: STATE_VIEW_LIQUIDITY_ABI,
          functionName: "getLiquidity",
          args: [p.pool as Hex],
        });
  return {
    version: p.version,
    manager,
    key: {
      currency0: p.token0,
      currency1: p.token1,
      fee: p.fee,
      tickSpacing: p.tickSpacing,
      hooks: zeroAddress,
    },
    decimals0: p.decimals0,
    decimals1: p.decimals1,
    sqrtPriceX96: p.sqrtPriceX96,
    tick: p.tick,
    liquidity,
    id: p.pool as Hex,
  };
}

/** Add to a position: one token's amount is given and the other worked out from the range. */
export async function prepareAdd(
  app: App,
  req: { version: "v3" | "v4"; positionId: string; token: string; amount: string },
  sessionId: string | null,
): Promise<ActionOf<"liquidity">> {
  const { account, client, profile } = await accountOnActiveChain(app);
  const id = BigInt(req.positionId);
  const p = await ownedPosition(app, req.version, id);
  const pool = await positionPool(client, profile, p);
  const names = await labels(client, profile, pool);
  const symbols: [string, string] = [names.t0.symbol, names.t1.symbol];
  const t = await resolveToken(client, profile, req.token);
  const at = inPool(profile, pool, t.address);
  const side = sameAddress(at, pool.key.currency0)
    ? 0
    : sameAddress(at, pool.key.currency1)
      ? 1
      : null;
  if (side === null)
    throw new AppError(
      "BadRequest",
      `position #${id} holds ${symbols[0]} and ${symbols[1]}, not ${t.symbol}`,
    );
  const amount = parseAmount(req.amount, side === 0 ? pool.decimals0 : pool.decimals1);
  const bps = app.policy().maxSlippageBps;
  const size = await sizeForAccount(
    client,
    account,
    pool,
    p.tickLower,
    p.tickUpper,
    side === 0 ? amount : null,
    side === 1 ? amount : null,
    bps,
    symbols,
  );
  const market = await checkMarket(app, client, profile, account, pool, size.expected, names);
  await requireDepositBalances(client, profile, account, pool, names, size.max);

  const steps = await depositApprovals(client, profile, account, pool, size.max);
  if (pool.version === "v3") {
    steps.push(
      txStep(
        profile,
        account,
        pool.manager,
        v3IncreaseData({
          tokenId: id,
          amount0Desired: size.max.amount0,
          amount1Desired: size.max.amount1,
          amount0Min: size.min.amount0,
          amount1Min: size.min.amount1,
          deadline: deadline(),
        }),
      ),
    );
  } else {
    const { data, value } = v4IncreaseData({
      key: pool.key,
      tokenId: id,
      liquidity: size.liquidity,
      amount0Max: size.max.amount0,
      amount1Max: size.max.amount1,
      owner: account,
      deadline: deadline(),
    });
    steps.push(txStep(profile, account, pool.manager, data, value));
  }
  const summary = summaryOf(
    profile,
    pool,
    names,
    {
      op: "add",
      tokenId: id,
      tickLower: p.tickLower,
      tickUpper: p.tickUpper,
      liquidity: size.liquidity,
      amount0: size.expected.amount0,
      amount1: size.expected.amount1,
      amount0Max: size.max.amount0,
      amount1Max: size.max.amount1,
      amount0Min: size.min.amount0,
      amount1Min: size.min.amount1,
      // On v4, adding also collects the position's fees, which CLOSE_CURRENCY pays to the account.
      fees0: pool.version === "v4" ? p.fees0 : 0n,
      fees1: pool.version === "v4" ? p.fees1 : 0n,
      percent: null,
      poolShare: poolShare(pool, p.tickLower, p.tickUpper, size.liquidity),
    },
    market,
  );
  return draftOf(app, sessionId, account, profile, summary, steps);
}

/**
 * Remove a share of a position and collect its fees, or (percent null) only collect its fees.
 * Everything is paid to the account; removing 100% closes the position but keeps its NFT.
 */
export async function prepareRemove(
  app: App,
  req: { version: "v3" | "v4"; positionId: string; percent: number | null },
  sessionId: string | null,
): Promise<ActionOf<"liquidity">> {
  const { account, client, profile } = await accountOnActiveChain(app);
  const id = BigInt(req.positionId);
  const p = await ownedPosition(app, req.version, id);
  const pool = await positionPool(client, profile, p);
  const names = await labels(client, profile, pool);
  const collectOnly = req.percent === null;
  if (!collectOnly && !(req.percent !== null && req.percent > 0 && req.percent <= 100))
    throw new AppError("BadRequest", "the share to remove must be more than 0% and at most 100%");
  if (collectOnly && p.fees0 === 0n && p.fees1 === 0n)
    throw new AppError("BadRequest", `${req.version} position #${id} has no uncollected fees`);
  if (!collectOnly && p.liquidity === 0n)
    throw new AppError(
      "BadRequest",
      `${req.version} position #${id} holds no liquidity; collect its fees instead`,
    );
  const percent = req.percent ?? 0;
  const liquidity =
    percent >= 100 ? p.liquidity : (p.liquidity * BigInt(Math.round(percent * 100))) / 10_000n;
  if (!collectOnly && liquidity === 0n)
    throw new AppError("BadRequest", "that share of the position is too small to remove");
  const [sa, sb] = [sqrtRatioAtTick(p.tickLower), sqrtRatioAtTick(p.tickUpper)];
  const bps = app.policy().maxSlippageBps;
  const expected = amountsForLiquidity(p.sqrtPriceX96, sa, sb, liquidity);
  const min = minAmountsForLiquidity(p.sqrtPriceX96, sa, sb, liquidity, bps);
  const data =
    pool.version === "v3"
      ? v3RemoveData({
          tokenId: id,
          liquidity,
          amount0Min: min.amount0,
          amount1Min: min.amount1,
          recipient: account,
          deadline: deadline(),
        })
      : v4RemoveData({
          key: pool.key,
          tokenId: id,
          liquidity,
          amount0Min: min.amount0,
          amount1Min: min.amount1,
          recipient: account,
          deadline: deadline(),
        });
  const summary = summaryOf(profile, pool, names, {
    op: collectOnly ? "collect" : "remove",
    tokenId: id,
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    liquidity,
    amount0: expected.amount0,
    amount1: expected.amount1,
    amount0Max: 0n,
    amount1Max: 0n,
    amount0Min: min.amount0,
    amount1Min: min.amount1,
    fees0: p.fees0,
    fees1: p.fees1,
    percent: collectOnly ? null : percent,
    poolShare: null,
  });
  return draftOf(app, sessionId, account, profile, summary, [
    txStep(profile, account, pool.manager, data),
  ]);
}

/** Below this share of the position's value, a rebalance does not swap. */
const MIN_SWAP_SHARE = 0.001;

/**
 * Rebalance a position (Req 24.10): empty it, swap toward the ratio the new range needs at the
 * current price, and open the new range in the same pool, as one action the owner approves once.
 *
 * The swap and the new position are sized from what emptying the position pays at the current
 * price, fees included, and from the swap's minimum output. The new position takes at most the
 * amounts shown, as an open would; if the price moves before the last step, part of it may come
 * from the account's balance, or the step reverts and everything stays in the account. The swap
 * uses the direct route, whose calldata is built here; the Trading API quotes a swap from funds
 * the account holds now, which these are not yet. When the swap runs through this pool, the new
 * deposit is sized at the price the quoter says the pool is left at, and the market check uses
 * that price too, so a swap that pushes the pool off the market is refused.
 */
export async function prepareRebalance(
  app: App,
  req: { version: "v3" | "v4"; positionId: string; range: RangeRequest },
  sessionId: string | null,
): Promise<ActionOf<"liquidity">> {
  const { account, client, profile } = await accountOnActiveChain(app);
  const id = BigInt(req.positionId);
  const p = await ownedPosition(app, req.version, id);
  if (p.liquidity === 0n)
    throw new AppError("BadRequest", `${req.version} position #${id} holds no liquidity to move`);
  const pool = await positionPool(client, profile, p);
  const names = await labels(client, profile, pool);
  const symbols: [string, string] = [names.t0.symbol, names.t1.symbol];
  const bps = app.policy().maxSlippageBps;

  // The new range, with prices read as base per quote, as the position is shown.
  const baseIs0 = !quoteIsToken0(profile, names.t0, names.t1);
  const { tickLower, tickUpper } = rangeTicks(req.range, pool, baseIs0);
  if (tickLower === p.tickLower && tickUpper === p.tickUpper)
    throw new AppError("BadRequest", `${req.version} position #${id} already has that range`);

  // 1. Empty the position, with minimums from the Policy's slippage as for any removal.
  const [sa, sb] = [sqrtRatioAtTick(p.tickLower), sqrtRatioAtTick(p.tickUpper)];
  const out = amountsForLiquidity(pool.sqrtPriceX96, sa, sb, p.liquidity);
  const outMin = minAmountsForLiquidity(pool.sqrtPriceX96, sa, sb, p.liquidity, bps);
  const removeData =
    pool.version === "v3"
      ? v3RemoveData({
          tokenId: id,
          liquidity: p.liquidity,
          amount0Min: outMin.amount0,
          amount1Min: outMin.amount1,
          recipient: account,
          deadline: deadline(),
        })
      : v4RemoveData({
          key: pool.key,
          tokenId: id,
          liquidity: p.liquidity,
          amount0Min: outMin.amount0,
          amount1Min: outMin.amount1,
          recipient: account,
          deadline: deadline(),
        });
  // What it pays at the current price with its fees, less a hair for rounding.
  const keep = (x: bigint) => x - x / 10_000n;
  const g0 = keep(out.amount0 + p.fees0);
  const g1 = keep(out.amount1 + p.fees1);

  // 2. Swap toward the new range's ratio at the current price, valued in token1's base units.
  const P = pool.sqrtPriceX96;
  const price = (Number(P) / 2 ** 96) ** 2;
  const unit = amountsForLiquidity(
    P,
    sqrtRatioAtTick(tickLower),
    sqrtRatioAtTick(tickUpper),
    10n ** 24n,
  );
  const [u0, u1] = [Number(unit.amount0), Number(unit.amount1)];
  const value = Number(g0) * price + Number(g1);
  const want0 = (value * u0) / (u0 * price + u1);
  const sell0 = Number(g0) - want0;
  const sellValue = sell0 > 0 ? sell0 * price : -sell0 * price;
  let swapDetail: RebalanceDetail["swap"] = null;
  let h0 = g0;
  let h1 = g1;
  let postPool: PoolState = pool;
  const steps: TxRequest[] = [txStep(profile, account, pool.manager, removeData)];
  if (value > 0 && sellValue / value >= MIN_SWAP_SHARE) {
    const zeroFor1 = sell0 > 0;
    const amountIn = zeroFor1
      ? BigInt(Math.floor(Math.min(sell0, Number(g0))))
      : BigInt(Math.floor(Math.min(-sell0 * price, Number(g1))));
    const [tokenIn, tokenOut] = zeroFor1
      ? [pool.key.currency0, pool.key.currency1]
      : [pool.key.currency1, pool.key.currency0];
    const quote = await quoteDirect(client, profile, {
      type: "EXACT_INPUT",
      amount: amountIn,
      tokenIn,
      tokenOut,
      chainId: profile.chainId,
      swapper: account,
      slippageBps: bps,
    });
    refuseHighImpact(quote);
    if (zeroFor1) {
      h0 = g0 - amountIn;
      h1 = g1 + quote.minimumOut;
    } else {
      h1 = g1 - amountIn;
      h0 = g0 + quote.minimumOut;
    }
    // The pool's price after the swap, when the route runs through it.
    const k = quote.hops.findIndex((h) => pool.id !== undefined && sameAddress(h.pool, pool.id));
    const after = k >= 0 ? quote.sqrtPricesAfter[k] : undefined;
    if (after) postPool = { ...pool, sqrtPriceX96: after, tick: tickAtSqrtRatio(after) };
    const now = BigInt(Math.floor(Date.now() / 1000));
    const routerDeadline = deadline();
    steps.push(
      ...(await directApprovals(client, profile, {
        account,
        token: tokenIn,
        amount: amountIn,
        deadline: routerDeadline,
        now,
      })),
      buildDirectSwap(profile, quote, { account, deadline: routerDeadline }),
    );
    const [inInfo, outInfo] = zeroFor1 ? [names.t0, names.t1] : [names.t1, names.t0];
    swapDetail = {
      tokenIn,
      tokenOut,
      symbolIn: inInfo.symbol,
      symbolOut: outInfo.symbol,
      decimalsIn: inInfo.decimals,
      decimalsOut: outInfo.decimals,
      amountIn,
      amountOut: quote.amountOut,
      minimumOut: quote.minimumOut,
      priceImpactPct: quote.priceImpactPct,
      route: quote.routeString,
    };
  }

  // 3. Open the new range with what the account then holds from the position, at the price the
  // pool is left at.
  // Only what the removal and the swap pay, so the maximums stay within it.
  const size = sizeDeposit(postPool, tickLower, tickUpper, h0, h1, bps, symbols, true);
  const market = await quoteMarket(app, client, profile, account, postPool, size.expected, names);
  if (!market.ok) {
    const shown = orient(market, !baseIs0);
    const [base, quote] = baseIs0 ? symbols : [symbols[1], symbols[0]];
    throw new AppError(
      "BadRequest",
      `${swapDetail ? "after the swap, " : ""}this pool's price would be ${sig(shown.price)} ${quote} per ${base}, ${offPct(shown).toFixed(2)}% from the market's ${sig(shown.mid)}, more than the ${(market.tolerance * 100).toFixed(2)}% its fee and the slippage limit allow. The app will not rebalance into it now; try a range that needs a smaller swap`,
    );
  }
  const approvals = await depositApprovals(client, profile, account, postPool, size.max);
  // A v4 deposit and the swap may both need the same ERC-20 allowance to Permit2.
  for (const a of approvals)
    if (!steps.some((s) => sameAddress(s.to, a.to) && s.data === a.data)) steps.push(a);
  steps.push(mintStep(profile, account, pool, tickLower, tickUpper, size));

  const from = rangePrices(profile, names.t0, names.t1, { ...p, sqrtPriceX96: pool.sqrtPriceX96 });
  const summary = summaryOf(
    profile,
    postPool,
    names,
    {
      op: "rebalance",
      tokenId: id,
      tickLower,
      tickUpper,
      liquidity: size.liquidity,
      amount0: size.expected.amount0,
      amount1: size.expected.amount1,
      amount0Max: size.max.amount0,
      amount1Max: size.max.amount1,
      amount0Min: size.min.amount0,
      amount1Min: size.min.amount1,
      fees0: p.fees0,
      fees1: p.fees1,
      percent: 100,
      poolShare: poolShare(postPool, tickLower, tickUpper, size.liquidity),
      rebalance: {
        fromTickLower: p.tickLower,
        fromTickUpper: p.tickUpper,
        fromPriceLower: from.priceLower,
        fromPriceUpper: from.priceUpper,
        withdraw0: out.amount0 + p.fees0,
        withdraw1: out.amount1 + p.fees1,
        withdraw0Min: outMin.amount0 + p.fees0,
        withdraw1Min: outMin.amount1 + p.fees1,
        swap: swapDetail,
      },
    },
    market,
  );
  return draftOf(app, sessionId, account, profile, summary, steps);
}
