import { SAFETY_VIOLATIONS } from "@epu-chain/shared";

/** Amounts arrive from the daemon as decimal strings. */
export function toBig(v: unknown): bigint {
  try {
    return BigInt(String(v ?? 0));
  } catch {
    return 0n;
  }
}

/** Format an integer amount with `decimals`, trimming trailing zeros and capping the fraction. */
export function units(v: unknown, decimals: number, maxFraction = 6): string {
  const n = toBig(v);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0").slice(0, maxFraction);
  frac = frac.replace(/0+$/, "");
  const w = whole.toLocaleString("en-US");
  return `${neg ? "-" : ""}${w}${frac ? `.${frac}` : ""}`;
}

export const MAX_UINT = (1n << 256n) - 1n;
export const MAX_UINT160 = (1n << 160n) - 1n;

export function usd(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "–";
  return n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: n !== 0 && Math.abs(n) < 1 ? Math.max(digits, 4) : digits,
    maximumFractionDigits: n !== 0 && Math.abs(n) < 1 ? Math.max(digits, 4) : digits,
  });
}

export function num(n: number, digits = 6): string {
  return n.toLocaleString("en-US", { maximumSignificantDigits: digits });
}

export const short = (a: string | null | undefined) =>
  a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "–";

export function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function countdown(ms: number): string {
  if (ms <= 0) return "expired";
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function ago(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ms).toLocaleDateString();
}

/** Plain-language names for policy violations. */
export const VIOLATIONS: Record<string, string> = {
  chainNotAllowed: "This chain is not in your allowed chains.",
  contractNotAllowed: "A step calls a contract outside your allowlist.",
  tokenNotAllowed: "A token is outside your allowed tokens.",
  unexpectedSpender: "An approval goes to an unexpected spender.",
  simulationFailed: "The simulation failed.",
  unexpectedOutflow: "The simulation shows tokens leaving that you did not choose to spend.",
  outputBelowMinimum: "The simulated output is below the quoted minimum.",
  perTxCapExceeded: "Above your per-transaction limit.",
  dailyCapExceeded: "Above your daily limit.",
  valuationUnavailable: "No reliable price to value this against your limits.",
  expired: "The action has expired.",
  foreignApproval: "The simulation shows an approval to an unknown spender.",
};

/** Violations nobody can override (the daemon refuses these outright). */
export const SAFETY: ReadonlySet<string> = SAFETY_VIOLATIONS;
