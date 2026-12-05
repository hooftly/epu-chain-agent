import { type Address, type ChainProfile, NATIVE_TOKEN, type Policy } from "@epu-chain/shared";
import { isUsd } from "./usd.ts";

const lower = (xs: readonly string[] | undefined) =>
  new Set((xs ?? []).map((x) => x.toLowerCase()));

function subset(next: readonly string[] | undefined, prev: readonly string[] | undefined): boolean {
  const allowed = lower(prev);
  for (const x of lower(next)) if (!allowed.has(x)) return false;
  return true;
}

function sameSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  return subset(a, b) && subset(b, a);
}

function mapSubset(next: Record<string, Address[]>, prev: Record<string, Address[]>): boolean {
  return Object.keys(next).every((k) => subset(next[k], prev[k]));
}

function mapSame(a: Record<string, Address[]>, b: Record<string, Address[]>): boolean {
  return mapSubset(a, b) && mapSubset(b, a);
}

/** Address Book entries as exact keys: the address in any case, the label as written. */
const entries = (p: Policy) =>
  new Set(p.recipients.map((r) => `${r.address.toLowerCase()} ${r.label}`));
const entriesSubset = (next: Policy, prev: Policy) => {
  const allowed = entries(prev);
  return [...entries(next)].every((e) => allowed.has(e));
};

/** Auto-lock as minutes, with "never" as infinity. */
const lockMinutes = (p: Policy) => p.autoLockMinutes ?? Number.POSITIVE_INFINITY;

/**
 * True when every field of `next` is no more permissive than in `prev`. Any other change is a
 * Loosening Change and needs the owner's password (Requirement 13.2).
 */
export function isTightening(prev: Policy, next: Policy): boolean {
  return (
    next.version === prev.version &&
    (next.approvalMode === "ask" || prev.approvalMode === "autopilot") &&
    (next.paused || !prev.paused) &&
    subset(next.allowedChains, prev.allowedChains) &&
    mapSubset(next.allowedTokens, prev.allowedTokens) &&
    mapSubset(next.allowedContracts, prev.allowedContracts) &&
    next.perTxCapUsd <= prev.perTxCapUsd &&
    next.dailyCapUsd <= prev.dailyCapUsd &&
    next.autopilotDepositDailyUsd <= prev.autopilotDepositDailyUsd &&
    next.maxSlippageBps <= prev.maxSlippageBps &&
    lockMinutes(next) <= lockMinutes(prev) &&
    // An entry is its address and label together, so renaming one counts as adding one.
    entriesSubset(next, prev)
  );
}

/** The Policy fields that differ between `a` and `b`, for the Activity Log. */
export function changedFields(a: Policy, b: Policy): string[] {
  return (Object.keys(b) as (keyof Policy)[]).filter(
    (k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]),
  );
}

/** Equality as the tightening order sees it: lists compare as sets of lowercase strings. */
export function samePolicy(a: Policy, b: Policy): boolean {
  return (
    a.version === b.version &&
    a.approvalMode === b.approvalMode &&
    a.paused === b.paused &&
    sameSet(a.allowedChains, b.allowedChains) &&
    mapSame(a.allowedTokens, b.allowedTokens) &&
    mapSame(a.allowedContracts, b.allowedContracts) &&
    a.perTxCapUsd === b.perTxCapUsd &&
    a.dailyCapUsd === b.dailyCapUsd &&
    a.autopilotDepositDailyUsd === b.autopilotDepositDailyUsd &&
    a.maxSlippageBps === b.maxSlippageBps &&
    lockMinutes(a) === lockMinutes(b) &&
    entriesSubset(a, b) &&
    entriesSubset(b, a)
  );
}

/** Changes that can only make the Policy stricter. Used by the no-password routes. */
export type TighteningOp =
  | { op: "pause" }
  | { op: "askMode" }
  | { op: "removeChain"; profileId: string }
  | { op: "removeToken"; profileId: string; token: Address }
  | { op: "removeContract"; profileId: string; contract: Address }
  | { op: "lowerPerTxCap"; usd: number }
  | { op: "lowerDailyCap"; usd: number }
  | { op: "lowerDepositLimit"; usd: number }
  | { op: "lowerSlippage"; bps: number }
  | { op: "shortenAutoLock"; minutes: number };

const without = (xs: Address[] | undefined, x: string) =>
  (xs ?? []).filter((y) => y.toLowerCase() !== x.toLowerCase());

/**
 * Apply a tightening operation. A value that would loosen the Policy, or that is not valid for
 * the field, leaves that field unchanged.
 */
export function tighten(p: Policy, change: TighteningOp): Policy {
  switch (change.op) {
    case "pause":
      return { ...p, paused: true };
    case "askMode":
      return { ...p, approvalMode: "ask" };
    case "removeChain":
      return { ...p, allowedChains: p.allowedChains.filter((c) => c !== change.profileId) };
    case "removeToken":
      return {
        ...p,
        allowedTokens: {
          ...p.allowedTokens,
          [change.profileId]: without(p.allowedTokens[change.profileId], change.token),
        },
      };
    case "removeContract":
      return {
        ...p,
        allowedContracts: {
          ...p.allowedContracts,
          [change.profileId]: without(p.allowedContracts[change.profileId], change.contract),
        },
      };
    case "lowerPerTxCap":
      return isUsd(change.usd) ? { ...p, perTxCapUsd: Math.min(p.perTxCapUsd, change.usd) } : p;
    case "lowerDailyCap":
      return isUsd(change.usd) ? { ...p, dailyCapUsd: Math.min(p.dailyCapUsd, change.usd) } : p;
    case "lowerDepositLimit":
      return isUsd(change.usd)
        ? { ...p, autopilotDepositDailyUsd: Math.min(p.autopilotDepositDailyUsd, change.usd) }
        : p;
    case "lowerSlippage":
      return Number.isInteger(change.bps) && change.bps >= 0
        ? { ...p, maxSlippageBps: Math.min(p.maxSlippageBps, change.bps) }
        : p;
    case "shortenAutoLock":
      return Number.isInteger(change.minutes) && change.minutes > 0
        ? { ...p, autoLockMinutes: Math.min(lockMinutes(p), change.minutes) }
        : p;
  }
}

/**
 * The contracts a profile names, as Settings lists them: the pinned router, Permit2, the wrapped
 * native token and the position managers (Req 24.9).
 */
export function namedContracts(profile: ChainProfile): { name: string; address: Address }[] {
  const u = profile.uniswap;
  return [
    { name: "Uniswap Universal Router", address: u.universalRouter.address },
    { name: "Permit2", address: u.permit2 },
    { name: `W${profile.nativeSymbol}`, address: profile.wrappedNative },
    { name: "Uniswap v3 position manager", address: u.v3PositionManager },
    ...(u.v4PositionManager
      ? [{ name: "Uniswap v4 PositionManager", address: u.v4PositionManager }]
      : []),
  ];
}

/** Contracts a fresh Policy allows on a profile: every contract it names. */
export function defaultContracts(profile: ChainProfile): Address[] {
  return namedContracts(profile).map((c) => c.address);
}

/**
 * The Policy a new install starts with: Ask Every Time, the profile's own tokens plus the native
 * asset, small caps, 0.5% slippage and a 30-minute auto-lock. The owner loosens it deliberately.
 */
export function defaultPolicy(profiles: ChainProfile[]): Policy {
  return {
    version: 1,
    approvalMode: "ask",
    paused: false,
    allowedChains: profiles.map((p) => p.id),
    allowedTokens: Object.fromEntries(
      profiles.map((p) => [p.id, [NATIVE_TOKEN as Address, ...p.tokens.map((t) => t.address)]]),
    ),
    allowedContracts: Object.fromEntries(profiles.map((p) => [p.id, defaultContracts(p)])),
    perTxCapUsd: 100,
    dailyCapUsd: 500,
    autopilotDepositDailyUsd: 1000,
    maxSlippageBps: 50,
    autoLockMinutes: 30,
    recipients: [],
  };
}
