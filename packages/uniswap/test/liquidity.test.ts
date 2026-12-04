import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  amountsForLiquidity,
  feesOwed,
  liquidityForAmounts,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  nearestUsableTick,
  Q96,
  sqrtRatioAtTick,
  tickAtSqrtRatio,
  tickBounds,
} from "../src/liquidity.ts";

describe("tick math", () => {
  test("matches TickMath at its bounds and at zero", () => {
    expect(sqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(sqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
    expect(sqrtRatioAtTick(0)).toBe(Q96);
    expect(() => sqrtRatioAtTick(MAX_TICK + 1)).toThrow("out of range");
    expect(() => sqrtRatioAtTick(1.5)).toThrow("out of range");
  });

  test("brackets a pool's real slot0", () => {
    // The v4 ETH/USDC 0.05% pool's slot0 on a mainnet fork: sqrtPriceX96 and its tick.
    const sqrtPriceX96 = 3_152_971_524_044_596_933_161_973n;
    const tick = -202_645;
    expect(sqrtRatioAtTick(tick)).toBeLessThanOrEqual(sqrtPriceX96);
    expect(sqrtRatioAtTick(tick + 1)).toBeGreaterThan(sqrtPriceX96);
    expect(tickAtSqrtRatio(sqrtPriceX96)).toBe(tick);
  });

  test("tickAtSqrtRatio inverts sqrtRatioAtTick", () => {
    fc.assert(
      fc.property(fc.integer({ min: MIN_TICK, max: MAX_TICK - 1 }), (t) => {
        expect(tickAtSqrtRatio(sqrtRatioAtTick(t))).toBe(t);
      }),
    );
    expect(tickAtSqrtRatio(MAX_SQRT_RATIO - 1n)).toBe(MAX_TICK - 1);
    expect(() => tickAtSqrtRatio(MAX_SQRT_RATIO)).toThrow("out of range");
  });

  test("usable ticks are multiples of the spacing, inside the bounds", () => {
    expect(tickBounds(60)).toEqual({ min: -887_220, max: 887_220 });
    expect(nearestUsableTick(-202_646, 10)).toBe(-202_650);
    // A half rounds up, as the Uniswap SDK's nearestUsableTick does.
    expect(nearestUsableTick(-202_645, 10)).toBe(-202_640);
    expect(nearestUsableTick(-4, 10)).toBe(0);
    expect(Object.is(nearestUsableTick(-4, 10), -0)).toBe(false);
    expect(nearestUsableTick(MAX_TICK, 200)).toBe(887_200);
    expect(nearestUsableTick(MIN_TICK, 1)).toBe(MIN_TICK);
  });
});

describe("liquidity amounts", () => {
  const sqrtP = 3_152_971_524_044_596_933_161_973n;
  const lower = sqrtRatioAtTick(-203_650);
  const upper = sqrtRatioAtTick(-201_650);

  test("in range, the liquidity two amounts fund holds no more than either", () => {
    const L = liquidityForAmounts(sqrtP, lower, upper, 10n ** 18n, 4_000n * 10n ** 6n);
    const { amount0, amount1 } = amountsForLiquidity(sqrtP, lower, upper, L);
    expect(amount0).toBeLessThanOrEqual(10n ** 18n);
    expect(amount1).toBeLessThanOrEqual(4_000n * 10n ** 6n);
    // One side is the limit and is used almost entirely.
    expect(10n ** 18n - amount0 < 10n ** 6n || 4_000n * 10n ** 6n - amount1 < 2n).toBe(true);
  });

  test("below the range a position is all token0, above it all token1", () => {
    const L = 10n ** 15n;
    expect(amountsForLiquidity(lower - 1n, lower, upper, L).amount1).toBe(0n);
    expect(amountsForLiquidity(lower - 1n, lower, upper, L).amount0).toBeGreaterThan(0n);
    expect(amountsForLiquidity(upper, lower, upper, L).amount0).toBe(0n);
    expect(amountsForLiquidity(upper, lower, upper, L).amount1).toBeGreaterThan(0n);
    // The order of the bounds does not matter.
    expect(amountsForLiquidity(sqrtP, upper, lower, L)).toEqual(
      amountsForLiquidity(sqrtP, lower, upper, L),
    );
  });

  test("amounts round down, so liquidity from them never needs more", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        (a0, a1) => {
          const L = liquidityForAmounts(sqrtP, lower, upper, a0, a1);
          const back = amountsForLiquidity(sqrtP, lower, upper, L);
          expect(back.amount0).toBeLessThanOrEqual(a0);
          expect(back.amount1).toBeLessThanOrEqual(a1);
        },
      ),
    );
  });
});

describe("fees owed", () => {
  test("is the fee growth since the last checkpoint times liquidity, in Q128", () => {
    const L = 10n ** 18n;
    expect(feesOwed(3n << 128n, 1n << 128n, L)).toBe(2n * L);
    expect(feesOwed(5n, 5n, L)).toBe(0n);
  });

  test("wraps like the pools' uint256 fee growth", () => {
    const max = (1n << 256n) - 1n;
    // Growth passed the top: from max - 1 to 1 is 3 units of growth.
    expect(feesOwed(1n, max - 1n, 1n << 128n)).toBe(3n);
  });
});
