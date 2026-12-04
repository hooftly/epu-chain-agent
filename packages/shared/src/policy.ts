import { z } from "zod";
import { Address } from "./primitives.ts";

export const ApprovalMode = z.enum(["ask", "autopilot"]);
export type ApprovalMode = z.output<typeof ApprovalMode>;

const Usd = z.number().finite().nonnegative();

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
  maxSlippageBps: z.number().int().min(0).max(10_000),
  autoLockMinutes: z.number().int().positive().nullable(),
});
export type Policy = z.output<typeof Policy>;

export const Violation = z.enum([
  "chainNotAllowed",
  "contractNotAllowed",
  "tokenNotAllowed",
  "unexpectedSpender",
  "simulationFailed",
  "unexpectedOutflow",
  "outputBelowMinimum",
  "perTxCapExceeded",
  "dailyCapExceeded",
  "valuationUnavailable",
  "expired",
  "foreignApproval",
]);
export type Violation = z.output<typeof Violation>;

/** Violations that block approval even when the owner approves by hand. */
export const SAFETY_VIOLATIONS: ReadonlySet<Violation> = new Set<Violation>([
  "contractNotAllowed",
  "unexpectedSpender",
  "simulationFailed",
  "unexpectedOutflow",
  "expired",
  "foreignApproval",
]);
