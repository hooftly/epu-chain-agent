import { z } from "zod";
import { Address } from "./primitives.ts";

export const ApprovalMode = z.enum(["ask", "autopilot"]);
export type ApprovalMode = z.output<typeof ApprovalMode>;

const Usd = z.number().finite().nonnegative();

/** One Address Book entry: a recipient Autopilot may send to. */
export const Recipient = z.object({
  address: Address,
  label: z.string().trim().min(1).max(64),
});
export type Recipient = z.output<typeof Recipient>;

/** The owner's signing limits. Agents may only tighten it; see `isTightening` in the policy package. */
export const Policy = z.object({
  version: z.literal(1),
  approvalMode: ApprovalMode,
  paused: z.boolean(),
  allowedChains: z.array(z.string()),
  allowedTokens: z.record(z.string(), z.array(Address)),
  allowedContracts: z.record(z.string(), z.array(Address)),
  perTxCapUsd: Usd,
  dailyCapUsd: Usd,
  /**
   * The most Autopilot may deposit into liquidity positions in 24 hours, in USD. A deposit stays
   * the account's, so it counts nothing toward the caps above; this bounds what a pool priced
   * wrongly can cost while no one is asked. Every deposit signed counts toward it, the owner's
   * too. Past it, deposits wait for the owner, who may approve them.
   */
  autopilotDepositDailyUsd: Usd.default(1000),
  maxSlippageBps: z.number().int().min(0).max(10_000),
  autoLockMinutes: z.number().int().positive().nullable(),
  /** The Address Book. Adding an entry loosens the Policy; removing one tightens it. */
  recipients: z.array(Recipient).default([]),
});
export type Policy = z.output<typeof Policy>;

export const Violation = z.enum([
  "chainNotAllowed",
  "contractNotAllowed",
  "unexpectedCall",
  "tokenNotAllowed",
  "unexpectedSpender",
  "simulationFailed",
  "unexpectedOutflow",
  "outputBelowMinimum",
  "perTxCapExceeded",
  "dailyCapExceeded",
  "depositLimitExceeded",
  "valuationUnavailable",
  "expired",
  "foreignApproval",
  "unexpectedRecipient",
  "recipientNotSaved",
  "ownerApprovalOnly",
]);
export type Violation = z.output<typeof Violation>;

/**
 * Violations that block approval even when the owner approves by hand. A contract, token, chain or
 * recipient the Policy does not list is not one: that is the owner's own setting, so the owner may
 * approve the action once or add what it needs (see `PolicyAdditions`).
 */
export const SAFETY_VIOLATIONS: ReadonlySet<Violation> = new Set<Violation>([
  "unexpectedCall",
  "unexpectedSpender",
  "simulationFailed",
  "unexpectedOutflow",
  "expired",
  "foreignApproval",
  "unexpectedRecipient",
]);

/**
 * What the Policy would have to list for an action's allowlist violations to clear: its chain
 * (`chainNotAllowed`), contracts (`contractNotAllowed`), tokens (`tokenNotAllowed`) and recipient
 * (`recipientNotSaved`). Empty lists when it needs nothing.
 */
export const PolicyAdditions = z.object({
  chains: z.array(z.string()),
  contracts: z.array(Address),
  tokens: z.array(Address),
  recipients: z.array(Address),
});
export type PolicyAdditions = z.output<typeof PolicyAdditions>;
