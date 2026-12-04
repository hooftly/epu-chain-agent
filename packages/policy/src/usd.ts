/** USD amounts are compared as integer micro-dollars so caps never depend on float arithmetic. */
export const USD_DECIMALS = 6;

const NUMBER_RE = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/;

/**
 * Convert a non-negative finite number to integer micro-dollars from its shortest decimal form
 * (the form `String(n)` prints, which is what a person typed). `round` decides the direction
 * when the number has more than six decimals.
 */
export function toMicros(n: number, round: "up" | "down"): bigint {
  if (!Number.isFinite(n) || n < 0) throw new RangeError("expected a non-negative finite number");
  const m = NUMBER_RE.exec(String(n));
  if (!m) throw new RangeError(`cannot parse ${n}`);
  const [, int = "0", frac = "", exp = "0"] = m;
  const digits = BigInt(int + frac);
  const shift = Number(exp) - frac.length + USD_DECIMALS;
  if (shift >= 0) return digits * 10n ** BigInt(shift);
  const div = 10n ** BigInt(-shift);
  const q = digits / div;
  return round === "up" && q * div !== digits ? q + 1n : q;
}

/** True when `n` is usable as a USD amount. */
export function isUsd(n: number | null | undefined): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}
