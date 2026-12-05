import {
  type Address,
  type ChainProfile,
  type DecodedStep,
  NATIVE_TOKEN,
  type PendingAction,
  type Policy,
  type PolicyAdditions,
  SAFETY_VIOLATIONS,
  type SimResult,
  sameAddress,
  Violation,
} from "@epu-chain/shared";
import { isUsd, toMicros } from "./usd.ts";

/** One transaction of an action: where it goes and what the Daemon's decoder found in it. */
export interface PolicyStep {
  to: Address;
  decoded: DecodedStep;
}

/** What an action claims to do. Its steps and simulated changes are checked against this. */
export type Intent =
  | { kind: "swap"; tokenIn: Address; tokenOut: Address; quotedOut: bigint }
  | { kind: "wrap" | "unwrap"; amount: bigint }
  | { kind: "send"; token: Address; recipient: Address; amount: bigint }
  | { kind: "call"; target: Address; value: bigint }
  | { kind: "revoke"; token: Address; spender: Address; via: "erc20" | "permit2" }
  | {
      kind: "liquidity";
      op: "open" | "add" | "remove" | "collect" | "rebalance";
      version: "v3" | "v4";
      manager: Address;
      /** The position changed, or for a rebalance the one emptied; null when opening one. */
      tokenId: bigint | null;
      /** The pool's tokens; on v4 the native asset is the zero address. */
      token0: Address;
      token1: Address;
      /** The most of each token a deposit may take; zero for remove and collect. */
      amount0Max: bigint;
      amount1Max: bigint;
      /** A rebalance's swap toward the new range's ratio, exact input; null when it has none. */
      swap?: { tokenIn: Address; tokenOut: Address; amountIn: bigint; quotedOut: bigint } | null;
    };

export interface PolicyInput {
  policy: Policy;
  profile: ChainProfile;
  account: Address;
  /** Unix time in milliseconds. */
  now: number;
  action: {
    steps: PolicyStep[];
    intent: Intent;
    expiresAt: number;
  };
  sim: SimResult;
  /**
   * USD value counted toward the caps: a swap's input, a send's amount, or every outflow of a
   * call, each quoted into the reference stablecoin. Null when an outflow cannot be quoted.
   * Ignored for kinds that count nothing.
   */
  outflowUsd: number | null;
  spentLast24hUsd: number;
  /**
   * For a deposit into a liquidity position, the USD value of the most it may take, and of the
   * deposits signed in the last 24 hours, for the Autopilot deposit limit. Missing or null when
   * it could not be valued.
   */
  depositUsd?: number | null;
  depositedLast24hUsd?: number;
  /**
   * The current owner of the position a liquidity action changes, read onchain. Anyone may add to
   * a v3 position, so an add to a position the account does not own would pay someone else.
   */
  positionOwner?: Address | null;
}

export interface PolicyResult {
  ok: boolean;
  violations: Violation[];
  /** What the Policy would have to list for the allowlist violations to clear. */
  additions: PolicyAdditions;
}

const includes = (list: readonly string[] | undefined, a: string) =>
  (list ?? []).some((x) => sameAddress(x, a));

/** What a check found: violations, and the Policy additions behind the allowlist ones. */
interface Found {
  add(v: Violation): void;
  has(v: Violation): boolean;
  /** `contractNotAllowed`, unless the Policy allows `address` on the action's chain. */
  contract(address: Address): void;
  /** `tokenNotAllowed`, unless the Policy allows `token` on the action's chain. */
  token(token: Address): void;
}

function findings(i: PolicyInput) {
  const violations = new Set<Violation>();
  const additions: PolicyAdditions = { chains: [], contracts: [], tokens: [], recipients: [] };
  const push = (list: Address[], a: Address) => {
    if (!includes(list, a)) list.push(a);
  };
  const found: Found = {
    add: (v) => void violations.add(v),
    has: (v) => violations.has(v),
    contract: (a) => {
      if (includes(i.policy.allowedContracts[i.profile.id], a)) return;
      violations.add("contractNotAllowed");
      push(additions.contracts, a);
    },
    token: (t) => {
      if (includes(i.policy.allowedTokens[i.profile.id], t)) return;
      violations.add("tokenNotAllowed");
      push(additions.tokens, t);
    },
  };
  return { found, violations, additions };
}

function deltaOf(sim: SimResult, token: string): bigint {
  for (const [key, value] of Object.entries(sim.deltas)) if (sameAddress(key, token)) return value;
  return 0n;
}

/** The lowest `tokenOut` delta the Policy accepts: quotedOut × (1 − maxSlippageBps), rounded up. */
export function minimumOut(quotedOut: bigint, maxSlippageBps: number): bigint {
  const keep = 10_000n - BigInt(maxSlippageBps);
  return (quotedOut * keep + 9_999n) / 10_000n;
}

/** The intent a stored action claims, read from its summary. */
export function intentOf(a: PendingAction): Intent {
  switch (a.kind) {
    case "swap":
      return {
        kind: "swap",
        tokenIn: a.summary.tokenIn,
        tokenOut: a.summary.tokenOut,
        quotedOut: a.quote?.amountOut ?? a.summary.amountOut,
      };
    case "wrap":
    case "unwrap":
      return { kind: a.kind, amount: a.summary.amount };
    case "send":
      return {
        kind: "send",
        token: a.summary.token,
        recipient: a.summary.recipient,
        amount: a.summary.amount,
      };
    case "call":
      return { kind: "call", target: a.summary.target, value: a.summary.value };
    case "revoke":
      return {
        kind: "revoke",
        token: a.summary.token,
        spender: a.summary.spender,
        via: a.summary.via,
      };
    case "liquidity":
      return {
        kind: "liquidity",
        op: a.summary.op,
        version: a.summary.version,
        manager: a.summary.manager,
        tokenId: a.summary.tokenId,
        token0: a.summary.token0,
        token1: a.summary.token1,
        amount0Max: a.summary.amount0Max,
        amount1Max: a.summary.amount1Max,
        swap: a.summary.rebalance?.swap
          ? {
              tokenIn: a.summary.rebalance.swap.tokenIn,
              tokenOut: a.summary.rebalance.swap.tokenOut,
              amountIn: a.summary.rebalance.swap.amountIn,
              quotedOut: a.summary.rebalance.swap.amountOut,
            }
          : null,
      };
  }
}

/**
 * Whether a kind's outflow counts toward the per-transaction and daily caps (Req 23.9). Liquidity
 * stays the account's, so opening, adding to, removing and collecting count nothing (Req 24.8).
 */
export function countsTowardCaps(kind: Intent["kind"]): boolean {
  return kind === "swap" || kind === "send" || kind === "call";
}

/** Which tokens may leave the account, and how much: a bigint cap, null for any amount. */
type Outflows = "any" | Map<string, bigint | null>;

function checkSwap(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "swap" }>,
  found: Found,
): Outflows {
  const { policy, profile, action, sim } = i;
  const router = profile.uniswap.universalRouter.address;
  const permit2 = profile.uniswap.permit2;

  for (const { to, decoded } of action.steps) {
    // Each step kind may only target the contract it is decoded for.
    let expectedTarget: string;
    switch (decoded.kind) {
      case "erc20Approve":
        expectedTarget = decoded.token;
        if (!sameAddress(decoded.spender, permit2)) found.add("unexpectedSpender");
        if (!sameAddress(decoded.token, intent.tokenIn)) found.add("unexpectedSpender");
        break;
      case "permit2Approve":
        expectedTarget = permit2;
        if (!sameAddress(decoded.spender, router)) found.add("unexpectedSpender");
        if (!sameAddress(decoded.token, intent.tokenIn)) found.add("unexpectedSpender");
        break;
      case "routerExecute":
        expectedTarget = router;
        if (!sameAddress(decoded.router, router)) found.add("unexpectedCall");
        break;
      case "wrap":
      case "unwrap":
        expectedTarget = profile.wrappedNative;
        break;
      default:
        // Transfers and arbitrary calls are never part of a swap.
        found.add("unexpectedCall");
        continue;
    }
    if (!sameAddress(to, expectedTarget)) found.add("unexpectedCall");
    else if (!(decoded.kind === "erc20Approve" && sameAddress(to, intent.tokenIn)))
      found.contract(to);
  }

  found.token(intent.tokenIn);
  found.token(intent.tokenOut);
  if (deltaOf(sim, intent.tokenOut) < minimumOut(intent.quotedOut, policy.maxSlippageBps)) {
    found.add("outputBelowMinimum");
  }
  return new Map([[intent.tokenIn.toLowerCase(), null]]);
}

/** The single step an action of this kind must have, or null after recording a violation. */
function onlyStep(i: PolicyInput, found: Found): PolicyStep | null {
  if (i.action.steps.length !== 1) {
    found.add("unexpectedCall");
    return null;
  }
  return i.action.steps[0] as PolicyStep;
}

function checkWrap(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "wrap" | "unwrap" }>,
  found: Found,
): Outflows {
  const weth = i.profile.wrappedNative;
  const step = onlyStep(i, found);
  if (step) {
    const d = step.decoded;
    if (d.kind !== intent.kind || !sameAddress(step.to, weth) || d.amount !== intent.amount) {
      found.add("unexpectedCall");
    }
    found.contract(weth);
  }
  const spent = intent.kind === "wrap" ? NATIVE_TOKEN : weth;
  return new Map([[spent.toLowerCase(), intent.amount]]);
}

function checkSend(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "send" }>,
  found: Found,
): Outflows {
  const step = onlyStep(i, found);
  if (step) {
    const d = step.decoded;
    if (sameAddress(intent.token, NATIVE_TOKEN)) {
      if (d.kind !== "nativeTransfer") found.add("unexpectedCall");
      else {
        if (!sameAddress(step.to, intent.recipient) || !sameAddress(d.to, intent.recipient)) {
          found.add("unexpectedRecipient");
        }
        if (d.amount !== intent.amount) found.add("unexpectedOutflow");
      }
    } else if (
      d.kind !== "erc20Transfer" ||
      !sameAddress(step.to, intent.token) ||
      !sameAddress(d.token, intent.token)
    ) {
      found.add("unexpectedCall");
    } else {
      if (!sameAddress(d.to, intent.recipient)) found.add("unexpectedRecipient");
      if (d.amount !== intent.amount) found.add("unexpectedOutflow");
    }
  }
  found.token(intent.token);
  if (!i.policy.recipients.some((r) => sameAddress(r.address, intent.recipient))) {
    found.add("recipientNotSaved");
  }
  return new Map([[intent.token.toLowerCase(), intent.amount]]);
}

function checkCall(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "call" }>,
  found: Found,
): Outflows {
  const step = onlyStep(i, found);
  if (step) {
    const d = step.decoded;
    if (
      d.kind !== "contractCall" ||
      !sameAddress(step.to, intent.target) ||
      !sameAddress(d.to, intent.target) ||
      d.value !== intent.value
    ) {
      found.add("unexpectedCall");
    }
  }
  // A contract call can do anything, so only the owner may approve it (Req 23.6).
  found.add("ownerApprovalOnly");
  return "any";
}

function checkRevoke(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "revoke" }>,
  found: Found,
): Outflows {
  const permit2 = i.profile.uniswap.permit2;
  // A revoke costs only gas, but gas is not capped: Autopilot revokes only tokens the owner allows,
  // so an agent cannot make it sign calls to a contract of its choosing.
  found.token(intent.token);
  const step = onlyStep(i, found);
  if (step) {
    const d = step.decoded;
    if (intent.via === "erc20") {
      if (d.kind !== "erc20Approve" || !sameAddress(step.to, intent.token))
        found.add("unexpectedCall");
      else if (
        !sameAddress(d.token, intent.token) ||
        !sameAddress(d.spender, intent.spender) ||
        d.amount !== 0n
      ) {
        found.add("unexpectedSpender");
      }
    } else if (d.kind !== "permit2Approve" || !sameAddress(step.to, permit2)) {
      found.add("unexpectedCall");
    } else if (
      !sameAddress(d.token, intent.token) ||
      !sameAddress(d.spender, intent.spender) ||
      d.amount !== 0n
    ) {
      found.add("unexpectedSpender");
    }
  }
  return new Map();
}

/**
 * A liquidity action (Req 24.5–24.11): approvals of its own tokens to the spender its version uses,
 * then one call to the profile's position manager for its version, which pays only the account.
 * Positions in pools with hooks are never changed. Opening and adding may take at most the
 * action's maximums; removing and collecting take nothing.
 */
function checkLiquidity(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "liquidity" }>,
  found: Found,
): Outflows {
  const { profile, account } = i;
  const permit2 = profile.uniswap.permit2;
  const manager =
    intent.version === "v3" ? profile.uniswap.v3PositionManager : profile.uniswap.v4PositionManager;
  if (!manager || !sameAddress(intent.manager, manager)) found.add("unexpectedCall");
  else found.contract(intent.manager);
  const adds = intent.op === "open" || intent.op === "add";
  const paid = [intent.token0, intent.token1].filter((t) => !sameAddress(t, NATIVE_TOKEN));
  // v3 takes tokens with an ERC-20 allowance; v4 through Permit2.
  const erc20Spender = intent.version === "v3" ? intent.manager : permit2;
  // The most of a token the deposit may take; nothing for anything else.
  const maxOf = (t: Address) =>
    !adds
      ? 0n
      : sameAddress(t, intent.token0)
        ? intent.amount0Max
        : sameAddress(t, intent.token1)
          ? intent.amount1Max
          : 0n;

  let calls = 0;
  for (const { to, decoded: d } of i.action.steps) {
    switch (d.kind) {
      case "erc20Approve":
        if (!sameAddress(to, d.token) || !includes(paid, d.token)) found.add("unexpectedCall");
        if (!adds || !sameAddress(d.spender, erc20Spender)) found.add("unexpectedSpender");
        // A v3 approval is to the position manager itself, so it may cover the deposit only (or
        // reset to zero first). A v4 one is to Permit2, as for a swap; Permit2's own is bounded.
        if (intent.version === "v3" && d.amount !== 0n && d.amount > maxOf(d.token))
          found.add("unexpectedCall");
        break;
      case "permit2Approve":
        if (intent.version !== "v4" || !sameAddress(to, permit2)) found.add("unexpectedCall");
        else found.contract(permit2);
        if (!adds || !includes(paid, d.token) || !sameAddress(d.spender, intent.manager))
          found.add("unexpectedSpender");
        if (d.amount > maxOf(d.token)) found.add("unexpectedCall");
        break;
      case "liquidity": {
        calls++;
        const sameToken = (a: Address | null, b: Address) => a === null || sameAddress(a, b);
        if (
          !sameAddress(to, intent.manager) ||
          !sameAddress(d.manager, intent.manager) ||
          d.version !== intent.version ||
          d.op !== intent.op ||
          (intent.op === "open" ? d.tokenId !== null : d.tokenId !== intent.tokenId) ||
          !sameToken(d.token0, intent.token0) ||
          !sameToken(d.token1, intent.token1) ||
          (d.hooks !== null && BigInt(d.hooks) !== 0n)
        ) {
          found.add("unexpectedCall");
        }
        if (d.recipients.some((r) => !sameAddress(r, account))) found.add("unexpectedRecipient");
        // ETH sent with the call pays a native side of the deposit, up to its maximum.
        if (d.value > maxOf(NATIVE_TOKEN as Address)) found.add("unexpectedCall");
        break;
      }
      default:
        found.add("unexpectedCall");
    }
  }
  if (calls !== 1) found.add("unexpectedCall");
  if (intent.tokenId !== null && !(i.positionOwner && sameAddress(i.positionOwner, account))) {
    found.add("unexpectedRecipient");
  }
  found.token(intent.token0);
  found.token(intent.token1);
  return adds
    ? new Map([
        [intent.token0.toLowerCase(), intent.amount0Max],
        [intent.token1.toLowerCase(), intent.amount1Max],
      ])
    : new Map();
}

/**
 * A rebalance (Req 24.10): empty a position, swap toward the new range's ratio, and open the new
 * range in the same pool, as one action. The removal comes first and the new position last, each
 * paying only the account; at most one swap through the pinned router sits between, with approvals
 * for its input and the deposit only, each no larger than it needs.
 *
 * As for an open, the account may part with each of the pair's tokens up to the new position's
 * maximum, and nothing else. That alone would not catch a swap paying someone else from the
 * withdrawn funds, so the swap is measured on its own step: it must pay the account at least its
 * slippage floor, and take no more than its input.
 */
function checkRebalance(
  i: PolicyInput,
  intent: Extract<Intent, { kind: "liquidity" }>,
  found: Found,
): Outflows {
  const { policy, profile, account, sim } = i;
  const router = profile.uniswap.universalRouter.address;
  const permit2 = profile.uniswap.permit2;
  const manager =
    intent.version === "v3" ? profile.uniswap.v3PositionManager : profile.uniswap.v4PositionManager;
  if (!manager || !sameAddress(intent.manager, manager)) found.add("unexpectedCall");
  else found.contract(intent.manager);
  const pair = [intent.token0, intent.token1];
  const paid = pair.filter((t) => !sameAddress(t, NATIVE_TOKEN));
  const swap = intent.swap ?? null;
  if (
    swap &&
    (!includes(pair, swap.tokenIn) ||
      !includes(pair, swap.tokenOut) ||
      sameAddress(swap.tokenIn, swap.tokenOut))
  )
    found.add("unexpectedCall");
  const maxOf = (t: Address) =>
    sameAddress(t, intent.token0)
      ? intent.amount0Max
      : sameAddress(t, intent.token1)
        ? intent.amount1Max
        : 0n;
  const steps = i.action.steps;
  let removes = 0;
  let opens = 0;
  let swaps = 0;
  for (const [k, { to, decoded: d }] of steps.entries()) {
    switch (d.kind) {
      case "liquidity": {
        const sameToken = (a: Address | null, b: Address) => a === null || sameAddress(a, b);
        const samePool =
          sameAddress(to, intent.manager) &&
          sameAddress(d.manager, intent.manager) &&
          d.version === intent.version &&
          sameToken(d.token0, intent.token0) &&
          sameToken(d.token1, intent.token1) &&
          (d.hooks === null || BigInt(d.hooks) === 0n);
        if (d.op === "remove" && k === 0) {
          removes++;
          if (!samePool || d.tokenId !== intent.tokenId || d.value !== 0n)
            found.add("unexpectedCall");
        } else if (d.op === "open" && k === steps.length - 1) {
          opens++;
          if (!samePool || d.tokenId !== null || d.value > maxOf(NATIVE_TOKEN as Address))
            found.add("unexpectedCall");
        } else {
          found.add("unexpectedCall");
        }
        if (d.recipients.some((r) => !sameAddress(r, account))) found.add("unexpectedRecipient");
        break;
      }
      case "routerExecute": {
        swaps++;
        if (!swap || !sameAddress(to, router) || !sameAddress(d.router, router)) {
          found.add("unexpectedCall");
          break;
        }
        found.contract(router);
        const native = sameAddress(swap.tokenIn, NATIVE_TOKEN) ? swap.amountIn : 0n;
        if (d.value > native) found.add("unexpectedCall");
        // What this step alone moved: at least the minimum out, no more than the amount in, and
        // nothing else spent.
        const own = Object.entries(sim.stepDeltas[k] ?? {});
        const out = own.find(([t]) => sameAddress(t, swap.tokenOut))?.[1] ?? 0n;
        if (out < minimumOut(swap.quotedOut, policy.maxSlippageBps))
          found.add("outputBelowMinimum");
        for (const [t, delta] of own)
          if (delta < 0n && (!sameAddress(t, swap.tokenIn) || -delta > swap.amountIn))
            found.add("unexpectedOutflow");
        break;
      }
      case "erc20Approve": {
        if (!sameAddress(to, d.token) || !includes(paid, d.token)) found.add("unexpectedCall");
        const forSwap = swap !== null && sameAddress(d.token, swap.tokenIn);
        if (sameAddress(d.spender, permit2)) {
          // Permit2 takes the swap's input, and a v4 deposit; what it may pass on is bounded.
          if (!forSwap && intent.version !== "v4") found.add("unexpectedSpender");
        } else if (intent.version === "v3" && sameAddress(d.spender, intent.manager)) {
          if (d.amount !== 0n && d.amount > maxOf(d.token)) found.add("unexpectedCall");
        } else {
          found.add("unexpectedSpender");
        }
        break;
      }
      case "permit2Approve": {
        if (!sameAddress(to, permit2)) found.add("unexpectedCall");
        else found.contract(permit2);
        if (!includes(paid, d.token)) found.add("unexpectedSpender");
        if (sameAddress(d.spender, router)) {
          if (!swap || !sameAddress(d.token, swap.tokenIn)) found.add("unexpectedSpender");
          else if (d.amount > swap.amountIn) found.add("unexpectedCall");
        } else if (intent.version === "v4" && sameAddress(d.spender, intent.manager)) {
          if (d.amount > maxOf(d.token)) found.add("unexpectedCall");
        } else {
          found.add("unexpectedSpender");
        }
        break;
      }
      default:
        found.add("unexpectedCall");
    }
  }
  if (removes !== 1 || opens !== 1 || swaps !== (swap ? 1 : 0)) found.add("unexpectedCall");
  if (!(i.positionOwner && sameAddress(i.positionOwner, account))) found.add("unexpectedRecipient");
  found.token(intent.token0);
  found.token(intent.token1);
  return new Map([
    [intent.token0.toLowerCase(), intent.amount0Max],
    [intent.token1.toLowerCase(), intent.amount1Max],
  ]);
}

/** Check an action against the Policy. Pure; returns every violation, in a fixed order. */
export function evaluate(i: PolicyInput): PolicyResult {
  const { policy, profile, action, sim } = i;
  const { intent } = action;
  const { found, violations: seen, additions } = findings(i);

  if (!policy.allowedChains.includes(profile.id)) {
    found.add("chainNotAllowed");
    additions.chains.push(profile.id);
  }

  let outflows: Outflows;
  switch (intent.kind) {
    case "swap":
      outflows = checkSwap(i, intent, found);
      break;
    case "wrap":
    case "unwrap":
      outflows = checkWrap(i, intent, found);
      break;
    case "send":
      outflows = checkSend(i, intent, found);
      break;
    case "call":
      outflows = checkCall(i, intent, found);
      break;
    case "revoke":
      outflows = checkRevoke(i, intent, found);
      break;
    case "liquidity":
      outflows =
        intent.op === "rebalance"
          ? checkRebalance(i, intent, found)
          : checkLiquidity(i, intent, found);
      break;
  }

  if (!sim.ok) found.add("simulationFailed");

  if (outflows !== "any") {
    for (const [token, delta] of Object.entries(sim.deltas)) {
      if (delta >= 0n) continue;
      const key = token.toLowerCase();
      if (!outflows.has(key)) found.add("unexpectedOutflow");
      else {
        const max = outflows.get(key);
        if (max !== null && max !== undefined && -delta > max) found.add("unexpectedOutflow");
      }
    }
    if (sim.nftTransfers.some((n) => n.direction === "out")) found.add("unexpectedOutflow");
  }

  if (countsTowardCaps(intent.kind)) {
    if (!isUsd(i.outflowUsd) || !isUsd(i.spentLast24hUsd)) {
      found.add("valuationUnavailable");
    } else {
      const outflow = toMicros(i.outflowUsd, "up");
      const spent = toMicros(i.spentLast24hUsd, "up");
      if (outflow > toMicros(policy.perTxCapUsd, "down")) found.add("perTxCapExceeded");
      if (spent + outflow > toMicros(policy.dailyCapUsd, "down")) found.add("dailyCapExceeded");
    }
  }

  // Deposits count nothing toward the caps, but Autopilot signs only so much of them a day.
  if (
    intent.kind === "liquidity" &&
    (intent.op === "open" || intent.op === "add" || intent.op === "rebalance")
  ) {
    if (!isUsd(i.depositUsd) || !isUsd(i.depositedLast24hUsd)) {
      found.add("valuationUnavailable");
    } else {
      const total = toMicros(i.depositedLast24hUsd, "up") + toMicros(i.depositUsd, "up");
      if (total > toMicros(policy.autopilotDepositDailyUsd, "down"))
        found.add("depositLimitExceeded");
    }
  }

  if (i.now >= action.expiresAt) found.add("expired");

  if (sim.foreignApprovals.length > 0) found.add("foreignApproval");

  if (found.has("recipientNotSaved") && intent.kind === "send")
    additions.recipients.push(intent.recipient);

  const violations = Violation.options.filter((v) => seen.has(v));
  return { ok: violations.length === 0, violations, additions };
}

/** In Ask mode the owner may approve unless a safety violation is present. */
export function ownerMayApprove(result: Pick<PolicyResult, "violations">): boolean {
  return !result.violations.some((v) => SAFETY_VIOLATIONS.has(v));
}

/** Autopilot signs without asking only when unpaused and every check passes; otherwise it asks. */
export function autopilotMayApprove(policy: Policy, result: Pick<PolicyResult, "ok">): boolean {
  return policy.approvalMode === "autopilot" && !policy.paused && result.ok;
}
