import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { toMicros } from "../src/usd.ts";

describe("toMicros", () => {
  test("reads the decimal a person typed", () => {
    expect(toMicros(0.1, "down")).toBe(100_000n);
    expect(toMicros(0.1 + 0.2, "down")).toBe(300_000n);
    expect(toMicros(12.3456789, "down")).toBe(12_345_678n);
    expect(toMicros(12.3456789, "up")).toBe(12_345_679n);
    expect(toMicros(1e-7, "down")).toBe(0n);
    expect(toMicros(1e-7, "up")).toBe(1n);
    expect(toMicros(1e21, "down")).toBe(10n ** 27n);
    expect(toMicros(0, "up")).toBe(0n);
  });

  test("rejects negative and non-finite input", () => {
    for (const n of [-1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => toMicros(n, "up")).toThrow();
  });

  test("whole cents convert exactly", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 50 }), (cents) => {
        expect(toMicros(cents / 100, "up")).toBe(BigInt(cents) * 10_000n);
        expect(toMicros(cents / 100, "down")).toBe(BigInt(cents) * 10_000n);
      }),
    );
  });

  test("rounding up never goes below rounding down, and they differ by at most one", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1e12, noNaN: true }), (n) => {
        const up = toMicros(n, "up");
        const down = toMicros(n, "down");
        expect(up - down === 0n || up - down === 1n).toBe(true);
      }),
    );
  });
});
