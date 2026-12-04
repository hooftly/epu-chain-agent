// Uniswap v3/v4 tick and liquidity math, ported exactly from v3-core TickMath and v3-periphery
// LiquidityAmounts. All integer arithmetic, so results match the contracts to the wei.

export const MIN_TICK = -887_272;
export const MAX_TICK = 887_272;
export const MIN_SQRT_RATIO = 4_295_128_739n;
export const MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342n;
export const Q96 = 1n << 96n;
const Q128 = 1n << 128n;
const MAX_UINT256 = (1n << 256n) - 1n;

const TICK_FACTORS: readonly [number, bigint][] = [
  [0x2, 0xfff97272373d413259a46990580e213an],
  [0x4, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
  [0x10, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20, 0xff973b41fa98c081472e6896dfb254c0n],
  [0x40, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80, 0xfe5dee046a99a2a811c461f1969c3053n],
  [0x100, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200, 0xf987a7253ac413176f2b074cf7815e54n],
  [0x400, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800, 0xe7159475a2c29b7443b29c7fa6e889d9n],
  [0x1000, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000, 0xa9f746462d870fdf8a65dc1f90e061e5n],
  [0x4000, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000, 0x31be135f97d08fd981231505542fcfa6n],
  [0x10000, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000, 0x5d6af8dedb81196699c329225ee604n],
  [0x40000, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000, 0x48a170391f7dc42444e8fa2n],
];

/** sqrt(1.0001^tick) as a Q64.96, exactly as TickMath.getSqrtRatioAtTick. */
export function sqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) {
    throw new Error(`tick ${tick} is out of range`);
  }
  const abs = Math.abs(tick);
  let ratio =
    abs & 0x1 ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, factor] of TICK_FACTORS) {
    if (abs & bit) ratio = (ratio * factor) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** The greatest tick whose sqrt ratio is at most `sqrtPriceX96`, as TickMath.getTickAtSqrtRatio. */
export function tickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 >= MAX_SQRT_RATIO) {
    throw new Error("price is out of range");
  }
  // A float estimate, then an exact correction against sqrtRatioAtTick.
  const ratio = (Number(sqrtPriceX96) / Number(Q96)) ** 2;
  let tick = Math.floor(Math.log(ratio) / Math.log(1.0001));
  tick = Math.max(MIN_TICK, Math.min(MAX_TICK, tick));
  while (tick > MIN_TICK && sqrtRatioAtTick(tick) > sqrtPriceX96) tick--;
  while (tick < MAX_TICK && sqrtRatioAtTick(tick + 1) <= sqrtPriceX96) tick++;
  return tick;
}

/** The lowest and highest ticks a pool with this spacing allows. */
export function tickBounds(spacing: number): { min: number; max: number } {
  return {
    min: Math.ceil(MIN_TICK / spacing) * spacing,
    max: Math.floor(MAX_TICK / spacing) * spacing,
  };
}

/** The usable tick nearest to `tick`, within the pool's bounds. */
export function nearestUsableTick(tick: number, spacing: number): number {
  const { min, max } = tickBounds(spacing);
  const rounded = Math.round(tick / spacing) * spacing;
  return Math.max(min, Math.min(max, rounded === 0 ? 0 : rounded));
}

const mulDiv = (a: bigint, b: bigint, d: bigint) => (a * b) / d;

function sorted(a: bigint, b: bigint): [bigint, bigint] {
  return a > b ? [b, a] : [a, b];
}

export function amount0ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint): bigint {
  const [lo, hi] = sorted(sqrtA, sqrtB);
  return mulDiv(liquidity << 96n, hi - lo, hi) / lo;
}

export function amount1ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint): bigint {
  const [lo, hi] = sorted(sqrtA, sqrtB);
  return mulDiv(liquidity, hi - lo, Q96);
}

/** Token amounts a position of `liquidity` holds at the current price, rounded down. */
export function amountsForLiquidity(
  sqrtPriceX96: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  liquidity: bigint,
): { amount0: bigint; amount1: bigint } {
  const [lo, hi] = sorted(sqrtA, sqrtB);
  if (sqrtPriceX96 <= lo) return { amount0: amount0ForLiquidity(lo, hi, liquidity), amount1: 0n };
  if (sqrtPriceX96 < hi) {
    return {
      amount0: amount0ForLiquidity(sqrtPriceX96, hi, liquidity),
      amount1: amount1ForLiquidity(lo, sqrtPriceX96, liquidity),
    };
  }
  return { amount0: 0n, amount1: amount1ForLiquidity(lo, hi, liquidity) };
}

export function liquidityForAmount0(sqrtA: bigint, sqrtB: bigint, amount0: bigint): bigint {
  const [lo, hi] = sorted(sqrtA, sqrtB);
  return mulDiv(amount0, mulDiv(lo, hi, Q96), hi - lo);
}

export function liquidityForAmount1(sqrtA: bigint, sqrtB: bigint, amount1: bigint): bigint {
  const [lo, hi] = sorted(sqrtA, sqrtB);
  return mulDiv(amount1, Q96, hi - lo);
}

/** The most liquidity both amounts can fund at the current price. */
export function liquidityForAmounts(
  sqrtPriceX96: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  amount0: bigint,
  amount1: bigint,
): bigint {
  const [lo, hi] = sorted(sqrtA, sqrtB);
  if (sqrtPriceX96 <= lo) return liquidityForAmount0(lo, hi, amount0);
  if (sqrtPriceX96 < hi) {
    const l0 = liquidityForAmount0(sqrtPriceX96, hi, amount0);
    const l1 = liquidityForAmount1(lo, sqrtPriceX96, amount1);
    // biome-ignore lint/complexity/useMathMinMax: bigints, which Math.min does not take
    return l0 < l1 ? l0 : l1;
  }
  return liquidityForAmount1(lo, hi, amount1);
}

/** Fees earned since the last checkpoint: fee growth is a wrapping uint256, as in the pools. */
export function feesOwed(growthNow: bigint, growthLast: bigint, liquidity: bigint): bigint {
  const delta = (growthNow - growthLast) & MAX_UINT256;
  return (delta * liquidity) / Q128;
}

/** Integer square root, rounded down. */
function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

const E18 = 10n ** 18n;

/**
 * The sqrt prices a price move of `bps` either way reaches: sqrtP × sqrt(1 ∓ bps / 10,000),
 * kept inside the pools' limits.
 */
export function sqrtPriceBounds(sqrtPriceX96: bigint, bps: number): { low: bigint; high: bigint } {
  const b = BigInt(Math.max(0, Math.min(9_999, Math.floor(bps))));
  const scale = (factor: bigint) => (sqrtPriceX96 * isqrt((factor * E18 * E18) / 10_000n)) / E18;
  const clamp = (x: bigint) =>
    x <= MIN_SQRT_RATIO ? MIN_SQRT_RATIO + 1n : x >= MAX_SQRT_RATIO ? MAX_SQRT_RATIO - 1n : x;
  return { low: clamp(scale(10_000n - b)), high: clamp(scale(10_000n + b)) };
}

type Amounts = { amount0: bigint; amount1: bigint };
const bigMax = (a: bigint, b: bigint) => (a > b ? a : b);
const bigMin = (a: bigint, b: bigint) => (a < b ? a : b);
const fold = (at: Amounts[], f: (a: bigint, b: bigint) => bigint): Amounts => ({
  amount0: at.map((x) => x.amount0).reduce(f),
  amount1: at.map((x) => x.amount1).reduce(f),
});

/**
 * The most of each token adding `liquidity` can take while the price stays within `bps` of now:
 * v4's amount maximums. A pool rounds what it takes up, so one unit is added to each.
 */
export function maxAmountsForLiquidity(
  sqrtPriceX96: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  liquidity: bigint,
  bps: number,
): Amounts {
  const { low, high } = sqrtPriceBounds(sqrtPriceX96, bps);
  const most = fold(
    [low, sqrtPriceX96, high].map((p) => amountsForLiquidity(p, sqrtA, sqrtB, liquidity)),
    bigMax,
  );
  const up = (x: bigint) => (x > 0n ? x + 1n : 0n);
  return { amount0: up(most.amount0), amount1: up(most.amount1) };
}

/**
 * The least of each token removing `liquidity` pays while the price stays within `bps` of now:
 * the minimums for a v3 or v4 decrease.
 */
export function minAmountsForLiquidity(
  sqrtPriceX96: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  liquidity: bigint,
  bps: number,
): Amounts {
  const { low, high } = sqrtPriceBounds(sqrtPriceX96, bps);
  return fold(
    [low, sqrtPriceX96, high].map((p) => amountsForLiquidity(p, sqrtA, sqrtB, liquidity)),
    bigMin,
  );
}

/**
 * The least of each token a v3 mint or increase with these desired amounts uses while the price
 * stays within `bps` of now. The position manager funds the most liquidity both amounts allow at
 * the price it meets, so each bound is worked out the same way.
 */
export function minAmountsForDesired(
  sqrtPriceX96: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  amount0Desired: bigint,
  amount1Desired: bigint,
  bps: number,
): Amounts {
  const { low, high } = sqrtPriceBounds(sqrtPriceX96, bps);
  return fold(
    [low, sqrtPriceX96, high].map((p) =>
      amountsForLiquidity(
        p,
        sqrtA,
        sqrtB,
        liquidityForAmounts(p, sqrtA, sqrtB, amount0Desired, amount1Desired),
      ),
    ),
    bigMin,
  );
}
