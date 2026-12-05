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

/**
 * A token amount, as the daemon's decimal string, for display: grouped, with at most 4 decimals
 * from 1 up and 4 significant digits below 1. Dust below 0.000001 shows as "<0.000001".
 */
export function tokenAmount(amount: string): string {
  const n = Number(amount);
  if (!Number.isFinite(n)) return amount;
  if (n > 0 && n < 0.000001) return "<0.000001";
  return n.toLocaleString(
    "en-US",
    Math.abs(n) >= 1 ? { maximumFractionDigits: 4 } : { maximumSignificantDigits: 4 },
  );
}

/** A holding's share of the total, in percent; null without a value or a positive total. */
export function sharePct(value: number | null, total: number): number | null {
  if (value === null || !Number.isFinite(value) || !(total > 0)) return null;
  return (value / total) * 100;
}

/** A share in percent with exactly one decimal, so a column lines up; a sliver shows as "<0.1%". */
export function pctText(pct: number): string {
  if (pct > 0 && pct < 0.05) return "<0.1%";
  return `${pct.toFixed(1)}%`;
}

export const short = (a: string | null | undefined) =>
  a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "–";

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
  contractNotAllowed: "A step calls a contract that is not in your allowed contracts.",
  unexpectedCall: "A step does not match what this action says it does.",
  tokenNotAllowed: "A token is outside your allowed tokens.",
  unexpectedSpender: "An approval goes to an unexpected spender.",
  simulationFailed: "The simulation failed.",
  unexpectedOutflow: "The simulation shows tokens leaving that you did not choose to spend.",
  outputBelowMinimum: "The simulated output is below the quoted minimum.",
  perTxCapExceeded: "Above your per-transaction limit.",
  dailyCapExceeded: "Above your daily limit.",
  depositLimitExceeded:
    "Above what Autopilot may deposit into liquidity in a day, so it waits for you.",
  valuationUnavailable: "No reliable price to value this against your limits.",
  expired: "The action has expired.",
  foreignApproval: "The simulation shows an approval to an unknown spender.",
  unexpectedRecipient: "A transfer goes to an address other than the recipient shown.",
  recipientNotSaved: "The recipient is not in your address book, so Autopilot will not send to it.",
  ownerApprovalOnly: "Contract calls always need your approval; Autopilot never signs them.",
};

/** Violations nobody can override (the daemon refuses these outright). */
export const SAFETY: ReadonlySet<string> = SAFETY_VIOLATIONS;

/** Who routed a swap, for the approval card. Actions stored before the field existed came from the API. */
export function quotedBy(source: "tradingApi" | "direct" | undefined): string {
  return source === "direct" ? "This app, from Uniswap v3 pools onchain" : "Uniswap Trading API";
}

/**
 * A Trading API route string in plain words, for example
 * "[v2] 35.00% = 0xB4e1…, [v3] 65.00% = [0.05%] 0x88e6…" becomes
 * "35% through one Uniswap v2 pool · 65% through one Uniswap v3 pool (0.05% fee)".
 * Anything unrecognised is returned as it came, so nothing is hidden.
 */
export function routeText(route: string): string {
  const parts = route.split(/,\s*(?=\[v\d\])/).map((segment) => {
    const m = /^\[(v\d)\]\s*([\d.]+)%\s*=\s*(.+)$/.exec(segment.trim());
    if (!m) return null;
    const [, version, pct, rest] = m as unknown as [string, string, string, string];
    // Only bracketed tags and hex ids; anything else means a format this does not know.
    if (!/^(?:\s*(?:\[[^\]]*\]|0x[0-9a-fA-F]+))+\s*$/.test(rest)) return null;
    const fees = [...rest.matchAll(/\[(\d+(?:\.\d+)?)%\]/g)].map((f) => `${Number(f[1])}%`);
    // v2 pools carry no fee tag; count their addresses instead.
    const pools = fees.length || rest.match(/(?<!\[)0x[0-9a-fA-F]{40}\b/g)?.length || 1;
    const what = pools === 1 ? `one Uniswap ${version} pool` : `${pools} Uniswap ${version} pools`;
    const fee = fees.length ? ` (${fees.join(", ")} fee${fees.length > 1 ? "s" : ""})` : "";
    return `${Number(pct)}% through ${what}${fee}`;
  });
  return parts.every((p) => p !== null) ? parts.join(" · ") : route;
}

/** Accept `host:port`, a URL without a path, or a full base URL; the result ends in /v1. */
export function baseUrlFrom(input: string): string {
  const raw = input.trim();
  const withScheme = /^[a-z]+:\/\//i.test(raw) ? raw : `http://${raw}`;
  try {
    const u = new URL(withScheme);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.origin}${path || "/v1"}`;
  } catch {
    return raw;
  }
}
