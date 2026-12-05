import { describe, expect, test } from "bun:test";
import { feeEstimate } from "../src/actions/activity.ts";

describe("feeEstimate", () => {
  const day = { hours: 24, swaps: 100, volumeUsd: 1_000_000, feesUsd: 3_500, lpFeesUsd: 3_000 };

  test("a deposit's share of what the pool's LPs kept over a day, and the APR on its value", () => {
    // 1% of the $3,000 LPs kept (not the $3,500 traders paid) is $30 a day; $30 a day on
    // $10,000 is 109.5% a year.
    expect(feeEstimate(day, 1, 10_000)).toEqual({ feesPerDayUsd: 30, aprPct: 109.5 });
  });

  test("a window shorter or longer than a day is scaled to one", () => {
    expect(feeEstimate({ ...day, hours: 12 }, 1, null)).toEqual({
      feesPerDayUsd: 60,
      aprPct: null,
    });
  });

  test("nothing to estimate without fees, a share of the pool or a window", () => {
    expect(feeEstimate(null, 1, 10_000)).toBeNull();
    expect(feeEstimate({ ...day, lpFeesUsd: null }, 1, 10_000)).toBeNull();
    expect(feeEstimate(day, null, 10_000)).toBeNull();
    expect(feeEstimate({ ...day, hours: 0 }, 1, 10_000)).toBeNull();
  });
});
