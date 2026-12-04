import { describe, expect, test } from "bun:test";
import { MAX_TWAP_SHORTFALL, twapShortfall } from "../src/actions/prepare.ts";

describe("direct quotes against the 30-minute TWAP", () => {
  test("the shortfall is the share of the input's value the output does not return", () => {
    expect(twapShortfall(100, 97)).toBeCloseTo(0.03, 12);
    expect(twapShortfall(100, 101)).toBeCloseTo(-0.01, 12);
  });

  test("an unknown or zero value gives no shortfall, leaving the Policy to decide", () => {
    expect(twapShortfall(null, 97)).toBeNull();
    expect(twapShortfall(100, null)).toBeNull();
    expect(twapShortfall(0, 1)).toBeNull();
    expect(twapShortfall(Number.NaN, 1)).toBeNull();
  });

  test("more than 5% short is refused", () => {
    expect(MAX_TWAP_SHORTFALL).toBe(0.05);
    expect((twapShortfall(100, 95.5) as number) > MAX_TWAP_SHORTFALL).toBe(false);
    expect((twapShortfall(100, 94.9) as number) > MAX_TWAP_SHORTFALL).toBe(true);
  });
});
