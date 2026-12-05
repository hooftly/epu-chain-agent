import { z } from "zod";
import { Violation } from "./policy.ts";
import { Address, BigIntish, Hex, TimestampMs, TxHash, UintIsh } from "./primitives.ts";

/** An unsigned transaction request as built by the Trading API or the Daemon. */
export const TxRequest = z.object({
  to: Address,
  from: Address,
  data: Hex,
  value: UintIsh.default(0n),
  chainId: z.number().int().positive(),
  gasLimit: UintIsh.optional(),
});
export type TxRequest = z.output<typeof TxRequest>;

/** What the Daemon's own decoder found in one transaction. */
export const DecodedStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("erc20Approve"), token: Address, spender: Address, amount: UintIsh }),
  z.object({
    kind: z.literal("permit2Approve"),
    token: Address,
    spender: Address,
    amount: UintIsh,
    expiration: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("routerExecute"),
    router: Address,
    commands: Hex,
    deadline: UintIsh,
    value: UintIsh,
  }),
  z.object({ kind: z.literal("wrap"), amount: UintIsh }),
  z.object({ kind: z.literal("unwrap"), amount: UintIsh }),
]);
export type DecodedStep = z.output<typeof DecodedStep>;

/** Result of simulating a Pending Action's steps as one bundle. */
export const SimResult = z.object({
  ok: z.boolean(),
  blockNumber: UintIsh,
  gasUsed: z.array(UintIsh),
  /** Net change per token for the account (native asset under the zero address), gas excluded. */
  deltas: z.record(z.string(), BigIntish),
  foreignApprovals: z.array(z.object({ token: Address, spender: Address })),
  revertReason: z.string().optional(),
});
export type SimResult = z.output<typeof SimResult>;

export const SwapSummary = z.object({
  side: z.enum(["exactIn", "exactOut"]),
  tokenIn: Address,
  tokenOut: Address,
  symbolIn: z.string(),
  symbolOut: z.string(),
  decimalsIn: z.number().int().min(0).max(36),
  decimalsOut: z.number().int().min(0).max(36),
  amountIn: UintIsh,
  amountOut: UintIsh,
  minimumOut: UintIsh,
  priceImpactPct: z.number().nullable(),
  gasFeeUsd: z.string().nullable(),
  route: z.string().nullable(),
  /** Who routed the swap: the Uniswap Trading API, or the Daemon from an onchain quote. */
  source: z.enum(["tradingApi", "direct"]).default("tradingApi"),
});
export type SwapSummary = z.output<typeof SwapSummary>;

export const PendingActionStatus = z.enum([
  "prepared",
  "awaiting_approval",
  "approved",
  "auto_approved",
  "signing",
  "submitted",
  "confirmed",
  "failed",
  "rejected",
  "expired",
  "refused_by_policy",
]);
export type PendingActionStatus = z.output<typeof PendingActionStatus>;

export const PendingAction = z.object({
  id: z.string().regex(/^pa_[a-z2-7]{12}$/),
  sessionId: z.string().nullable(),
  profileId: z.string(),
  account: Address,
  kind: z.enum(["swap", "wrap", "unwrap"]),
  summary: SwapSummary,
  steps: z.array(TxRequest).min(1),
  decoded: z.array(DecodedStep),
  /** requestId is the Trading API's; a direct route has none. */
  quote: z.object({ requestId: z.string().nullable(), amountOut: UintIsh }).nullable(),
  sim: SimResult,
  policy: z.object({ ok: z.boolean(), violations: z.array(Violation) }),
  status: PendingActionStatus,
  createdAt: TimestampMs,
  expiresAt: TimestampMs,
  txHashes: z.array(TxHash),
});
export type PendingAction = z.output<typeof PendingAction>;
