import {
  type Address,
  type ChainProfile,
  type DecodedStep,
  type Policy,
  SAFETY_VIOLATIONS,
  type SimResult,
  Violation,
} from "@epu-chain/shared";
import { isUsd, toMicros } from "./usd.ts";

/** One transaction of an action: where it goes and what the Daemon's decoder found in it. */
export interface PolicyStep {
  to: Address;
  decoded: DecodedStep;
}

export interface PolicyInput {
  policy: Policy;
  profile: ChainProfile;
  account: Address;
  /** Unix time in milliseconds. */
  now: number;
  action: {
    steps: PolicyStep[];
    quotedOut: bigint;
    tokenIn: Address;
    tokenOut: Address;
    expiresAt: number;
  };
  sim: SimResult;
  /** USD value of the outflow at the 30-minute TWAP; null when no TWAP is available. */
  outflowUsdTwap: number | null;
  spentLast24hUsd: number;
}

export interface PolicyResult {
  ok: boolean;
  violations: Violation[];
}

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const includes = (list: readonly string[] | undefined, a: string) =>
  (list ?? []).some((x) => eq(x, a));

function deltaOf(sim: SimResult, token: string): bigint {
  for (const [key, value] of Object.entries(sim.deltas)) if (eq(key, token)) return value;
  return 0n;
}

/** The lowest `tokenOut` delta the Policy accepts: quotedOut × (1 − maxSlippageBps), rounded up. */
export function minimumOut(quotedOut: bigint, maxSlippageBps: number): bigint {
  const keep = 10_000n - BigInt(maxSlippageBps);
  return (quotedOut * keep + 9_999n) / 10_000n;
}

/** Check an action against the Policy. Pure; returns every violation, in a fixed order. */
export function evaluate(i: PolicyInput): PolicyResult {
  const { policy, profile, action, sim } = i;
  const found = new Set<Violation>();
  const router = profile.uniswap.universalRouter.address;
  const permit2 = profile.uniswap.permit2;
  const contracts = policy.allowedContracts[profile.id];
  const tokens = policy.allowedTokens[profile.id];

  if (!policy.allowedChains.includes(profile.id)) found.add("chainNotAllowed");

  for (const { to, decoded } of action.steps) {
    // Each step kind may only target the contract it is decoded for.
    let expectedTarget: string;
    switch (decoded.kind) {
      case "erc20Approve":
        expectedTarget = decoded.token;
        if (!eq(decoded.spender, permit2)) found.add("unexpectedSpender");
        if (!eq(decoded.token, action.tokenIn)) found.add("unexpectedSpender");
        break;
      case "permit2Approve":
        expectedTarget = permit2;
        if (!eq(decoded.spender, router)) found.add("unexpectedSpender");
        if (!eq(decoded.token, action.tokenIn)) found.add("unexpectedSpender");
        break;
      case "routerExecute":
        expectedTarget = router;
        if (!eq(decoded.router, router)) found.add("contractNotAllowed");
        break;
      case "wrap":
      case "unwrap":
        expectedTarget = profile.wrappedNative;
        break;
    }
    if (!eq(to, expectedTarget)) found.add("contractNotAllowed");
    const inputTokenApproval = decoded.kind === "erc20Approve" && eq(to, action.tokenIn);
    if (!inputTokenApproval && !includes(contracts, to)) found.add("contractNotAllowed");
  }

  if (!includes(tokens, action.tokenIn) || !includes(tokens, action.tokenOut)) {
    found.add("tokenNotAllowed");
  }

  if (!sim.ok) found.add("simulationFailed");

  for (const [token, delta] of Object.entries(sim.deltas)) {
    if (delta < 0n && !eq(token, action.tokenIn)) found.add("unexpectedOutflow");
  }

  if (deltaOf(sim, action.tokenOut) < minimumOut(action.quotedOut, policy.maxSlippageBps)) {
    found.add("outputBelowMinimum");
  }

  if (!isUsd(i.outflowUsdTwap) || !isUsd(i.spentLast24hUsd)) {
    found.add("valuationUnavailable");
  } else {
    const outflow = toMicros(i.outflowUsdTwap, "up");
    const spent = toMicros(i.spentLast24hUsd, "up");
    if (outflow > toMicros(policy.perTxCapUsd, "down")) found.add("perTxCapExceeded");
    if (spent + outflow > toMicros(policy.dailyCapUsd, "down")) found.add("dailyCapExceeded");
  }

  if (i.now >= action.expiresAt) found.add("expired");

  if (sim.foreignApprovals.length > 0) found.add("foreignApproval");

  const violations = Violation.options.filter((v) => found.has(v));
  return { ok: violations.length === 0, violations };
}

/** In Ask mode the owner may approve unless a safety violation is present. */
export function ownerMayApprove(result: PolicyResult): boolean {
  return !result.violations.some((v) => SAFETY_VIOLATIONS.has(v));
}

/** Autopilot signs without asking only when unpaused and every check passes; otherwise it asks. */
export function autopilotMayApprove(policy: Policy, result: PolicyResult): boolean {
  return policy.approvalMode === "autopilot" && !policy.paused && result.ok;
}

/** The re-check made just before signing, given who approved the action. */
export function mayExecute(
  approver: "owner" | "autopilot",
  policy: Policy,
  recheck: PolicyResult,
): boolean {
  return approver === "owner" ? ownerMayApprove(recheck) : autopilotMayApprove(policy, recheck);
}
