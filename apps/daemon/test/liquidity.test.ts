import { describe, expect, test } from "bun:test";
import { sqrtRatioAtTick } from "@epu-chain/uniswap";
import { zeroAddress } from "viem";
import { type PoolState, rangeTicks, sizeDeposit } from "../src/actions/liquidity.ts";

const pool = (tick: number, tickSpacing: number) => ({
  key: {
    currency0: zeroAddress,
    currency1: zeroAddress,
    fee: 3000,
    tickSpacing,
    hooks: zeroAddress,
  },
  tick,
  decimals0: 18,
  decimals1: 18,
});

describe("rangeTicks", () => {
  test("a percentage range always holds the current price, even narrower than one spacing", () => {
    for (const [tick, spacing, percent] of [
      [120, 200, 0.1],
      [199, 200, 0.01],
      [-1, 60, 0.001],
      [0, 10, 5],
      [-887_000, 200, 1],
    ] as const) {
      const r = rangeTicks({ percent }, pool(tick, spacing), true);
      expect(r.tickLower).toBeLessThanOrEqual(tick);
      expect(r.tickUpper).toBeGreaterThan(tick);
      expect(Math.abs(r.tickLower % spacing)).toBe(0);
      expect(Math.abs(r.tickUpper % spacing)).toBe(0);
    }
  });

  test("explicit prices round to the nearest usable ticks, and full is the whole range", () => {
    // Prices of tokenA in tokenB with equal decimals are 1.0001^tick.
    const r = rangeTicks({ min: 1.0001 ** 590, max: 1.0001 ** 1210 }, pool(0, 60), true);
    expect(r).toEqual({ tickLower: 600, tickUpper: 1200 });
    expect(rangeTicks("full", pool(0, 60), true)).toEqual({
      tickLower: -887_220,
      tickUpper: 887_220,
    });
  });
});

describe("sizeDeposit on v3", () => {
  const v3 = (tick: number) =>
    ({
      ...pool(tick, 60),
      version: "v3",
      sqrtPriceX96: sqrtRatioAtTick(tick),
    }) as unknown as PoolState;
  const both = (tick: number, lo: number, hi: number) =>
    sizeDeposit(v3(tick), lo, hi, 10n ** 18n, 10n ** 18n, 50, ["A", "B"]);

  test("a range above the price offers only token0, and one below it only token1", () => {
    const above = both(0, 600, 1200);
    expect(above.max.amount1).toBe(0n);
    expect(above.min.amount1).toBe(0n);
    expect(above.max.amount0).toBe(10n ** 18n);
    const below = both(0, -1200, -600);
    expect(below.max.amount0).toBe(0n);
    expect(below.max.amount1).toBe(10n ** 18n);
  });

  test("a range around the price offers both amounts given", () => {
    const around = both(0, -600, 600);
    expect(around.max).toEqual({ amount0: 10n ** 18n, amount1: 10n ** 18n });
    expect(around.min.amount0).toBeGreaterThan(0n);
    expect(around.min.amount1).toBeGreaterThan(0n);
  });
});

describe("sizeDeposit on v4", () => {
  const at = (version: "v3" | "v4", tick: number) =>
    ({
      ...pool(tick, 60),
      version,
      sqrtPriceX96: sqrtRatioAtTick(tick),
    }) as unknown as PoolState;
  const usdc = 1_000n * 10n ** 18n;
  // A narrow range around the price, where a small move changes the ratio a lot.
  const [lo, hi] = [-480, 540];

  test("takes the amounts given at the current price, as v3 does", () => {
    const v4 = sizeDeposit(at("v4", 0), lo, hi, null, usdc, 50, ["ETH", "USDC"]);
    const v3 = sizeDeposit(at("v3", 0), lo, hi, null, usdc, 50, ["ETH", "USDC"]);
    expect(v4.liquidity).toBe(v3.liquidity);
    // All of the amount given, to rounding, rather than what fits the band's worst edge.
    expect(usdc - v4.expected.amount1).toBeLessThanOrEqual(1n);
    // The maximums allow for the slippage band, so they are above what it takes now.
    expect(v4.max.amount1).toBeGreaterThan(usdc);
    expect(v4.max.amount0).toBeGreaterThan(v4.expected.amount0);
  });

  test("within keeps the maximums within the amounts given, and so takes less now", () => {
    const eth = 2n * 10n ** 18n;
    const s = sizeDeposit(at("v4", 0), lo, hi, eth, usdc, 50, ["ETH", "USDC"], true);
    expect(s.max.amount0).toBeLessThanOrEqual(eth);
    expect(s.max.amount1).toBeLessThanOrEqual(usdc);
    const free = sizeDeposit(at("v4", 0), lo, hi, eth, usdc, 50, ["ETH", "USDC"]);
    expect(s.liquidity).toBeLessThan(free.liquidity);
  });
});
