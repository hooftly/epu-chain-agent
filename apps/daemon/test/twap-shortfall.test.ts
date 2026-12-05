import { describe, expect, test } from "bun:test";
import { MAX_TWAP_SHORTFALL, twapCheck } from "../src/actions/prepare.ts";

describe("direct quotes against the 30-minute TWAP", () => {
  test("a quote within 5% of the input's value passes, exactly 5% included", () => {
    expect(MAX_TWAP_SHORTFALL).toBe(0.05);
    expect(twapCheck(100, 101)).toBeNull();
    expect(twapCheck(100, 97)).toBeNull();
    expect(twapCheck(100, 95)).toBeNull();
    expect(twapCheck(1_234.56, 1_234.56 * 0.95)).toBeNull();
  });

  test("more than 5% short is refused, with the shortfall", () => {
    expect(twapCheck(100, 94.9)).toEqual({ refuse: "offPrice", shortfallPct: 5.1 });
    expect(twapCheck(4_755_450, 3_837_008)).toEqual({ refuse: "offPrice", shortfallPct: 19.3 });
  });

  test("a side that cannot be valued is refused: the Policy values only the input", () => {
    expect(twapCheck(null, 97)).toEqual({ refuse: "unvalued" });
    expect(twapCheck(100, null)).toEqual({ refuse: "unvalued" });
    expect(twapCheck(0, 1)).toEqual({ refuse: "unvalued" });
    expect(twapCheck(Number.NaN, 1)).toEqual({ refuse: "unvalued" });
    expect(twapCheck(100, Number.POSITIVE_INFINITY)).toEqual({ refuse: "unvalued" });
  });
});
