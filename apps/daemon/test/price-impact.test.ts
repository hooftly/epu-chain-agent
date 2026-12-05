import { describe, expect, test } from "bun:test";
import { type DirectQuote, priceImpactPct } from "@epu-chain/uniswap";
import { MAX_PRICE_IMPACT_PCT, refuseHighImpact } from "../src/actions/prepare.ts";

const E18 = 10n ** 18n;

describe("priceImpactPct", () => {
  test("the swap's rate against a probe's at a thousandth of the size", () => {
    // The probe gets 2,000 per unit; the swap 1,900: 5% worse.
    const probe = { amountIn: E18 / 1000n, amountOut: 2n * E18 };
    expect(priceImpactPct({ amountIn: E18, amountOut: 2_000n * E18 }, probe)).toBe(0);
    expect(priceImpactPct({ amountIn: E18, amountOut: 1_900n * E18 }, probe)).toBe(5);
    expect(priceImpactPct({ amountIn: E18, amountOut: 1_234n * E18 }, probe)).toBe(38.3);
    // Rounding that makes the swap look a hair better than the probe is no impact.
    expect(
      priceImpactPct(
        { amountIn: E18, amountOut: 2_000_001n * E18 },
        { ...probe, amountOut: 2_000n * E18 },
      ),
    ).toBe(0);
  });

  test("a probe too small to measure, or an empty swap, gives no figure", () => {
    expect(
      priceImpactPct(
        { amountIn: 5_000_000n, amountOut: E18 },
        { amountIn: 5_000n, amountOut: E18 / 1000n },
      ),
    ).toBeNull();
    expect(
      priceImpactPct({ amountIn: E18, amountOut: E18 }, { amountIn: E18, amountOut: 9_999n }),
    ).toBeNull();
    expect(
      priceImpactPct({ amountIn: 0n, amountOut: E18 }, { amountIn: E18, amountOut: E18 }),
    ).toBeNull();
  });
});

describe("refuseHighImpact", () => {
  const quote = (priceImpactPct: number | null, source: "direct" | "tradingApi" = "direct") =>
    ({ source, priceImpactPct }) as unknown as DirectQuote;

  test("a direct quote may move the price up to the limit", () => {
    expect(MAX_PRICE_IMPACT_PCT).toBe(5);
    expect(() => refuseHighImpact(quote(5))).not.toThrow();
    expect(() => refuseHighImpact(quote(null))).not.toThrow();
    expect(() => refuseHighImpact(quote(5.01))).toThrow("moves the price 5.01% for this amount");
  });

  test("the Trading API's quotes are not limited here", () => {
    expect(() => refuseHighImpact(quote(40, "tradingApi"))).not.toThrow();
  });
});
