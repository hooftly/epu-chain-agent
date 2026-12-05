import { z } from "zod";
import { MAX_DECIMALS } from "./chain.ts";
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
  /** A plain native-asset payment: empty calldata with value. */
  z.object({ kind: z.literal("nativeTransfer"), to: Address, amount: UintIsh }),
  z.object({ kind: z.literal("erc20Transfer"), token: Address, to: Address, amount: UintIsh }),
  /** Any call, decoded from the signature stored with a contract-call action, or left raw. */
  z.object({
    kind: z.literal("contractCall"),
    to: Address,
    selector: Hex,
    signature: z.string().nullable(),
    args: z.array(z.string()).nullable(),
    value: UintIsh,
  }),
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
  /** ERC-721 transfers to or from the account. */
  nftTransfers: z
    .array(
      z.object({
        contract: Address,
        tokenId: UintIsh,
        direction: z.enum(["in", "out"]),
        /** How many, for an ERC-1155 token. Absent for an ERC-721 token, which is one. */
        amount: UintIsh.optional(),
      }),
    )
    .default([]),
  revertReason: z.string().optional(),
});
export type SimResult = z.output<typeof SimResult>;

export const SwapSummary = z.object({
  side: z.enum(["exactIn", "exactOut"]),
  tokenIn: Address,
  tokenOut: Address,
  symbolIn: z.string(),
  symbolOut: z.string(),
  decimalsIn: z.number().int().min(0).max(MAX_DECIMALS),
  decimalsOut: z.number().int().min(0).max(MAX_DECIMALS),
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

/** Converting between the native asset and the wrapped native token. */
export const WrapSummary = z.object({ amount: UintIsh });
export type WrapSummary = z.output<typeof WrapSummary>;

export const SendSummary = z.object({
  /** The token sent; the zero address for the native asset. */
  token: Address,
  symbol: z.string(),
  decimals: z.number().int().min(0).max(MAX_DECIMALS),
  amount: UintIsh,
  recipient: Address,
  /** The ENS name the recipient was given as, if any. */
  ensName: z.string().nullable(),
  /** The recipient's Address Book label when the action was prepared. */
  label: z.string().nullable(),
  recipientIsContract: z.boolean(),
});
export type SendSummary = z.output<typeof SendSummary>;

export const CallSummary = z.object({
  target: Address,
  /** The function as given, e.g. "transfer(address,uint256)"; null for raw calldata. */
  signature: z.string().nullable(),
  args: z.array(z.string()).nullable(),
  value: UintIsh,
  targetIsContract: z.boolean(),
});
export type CallSummary = z.output<typeof CallSummary>;

export const RevokeSummary = z.object({
  token: Address,
  symbol: z.string(),
  decimals: z.number().int().min(0).max(MAX_DECIMALS),
  spender: Address,
  /** A name for the spender when the App knows it, such as "Permit2". */
  spenderName: z.string().nullable(),
  via: z.enum(["erc20", "permit2"]),
  /** The allowance being removed, read when the action was prepared. */
  previous: UintIsh,
});
export type RevokeSummary = z.output<typeof RevokeSummary>;

/** Symbol and decimals for each token an action's card names, simulated changes included. */
export const TokenLabels = z.record(
  z.string(),
  z.object({
    symbol: z.string(),
    decimals: z.number().int().min(0).max(MAX_DECIMALS),
    /** The native asset or one of the profile's tokens. Any contract can call itself "ETH". */
    listed: z.boolean().default(false),
  }),
);
export type TokenLabels = z.output<typeof TokenLabels>;

const ActionBase = z.object({
  id: z.string().regex(/^pa_[a-z2-7]{12}$/),
  sessionId: z.string().nullable(),
  profileId: z.string(),
  account: Address,
  steps: z.array(TxRequest).min(1),
  decoded: z.array(DecodedStep),
  /** requestId is the Trading API's; a direct route has none. Swaps only. */
  quote: z.object({ requestId: z.string().nullable(), amountOut: UintIsh }).nullable(),
  sim: SimResult,
  policy: z.object({ ok: z.boolean(), violations: z.array(Violation) }),
  status: PendingActionStatus,
  createdAt: TimestampMs,
  expiresAt: TimestampMs,
  txHashes: z.array(TxHash),
  tokens: TokenLabels.default({}),
});

/** An unsigned action, one schema per kind. Each kind's summary says what its steps must do. */
export const PendingAction = z.discriminatedUnion("kind", [
  ActionBase.extend({ kind: z.literal("swap"), summary: SwapSummary }),
  ActionBase.extend({ kind: z.literal("wrap"), summary: WrapSummary }),
  ActionBase.extend({ kind: z.literal("unwrap"), summary: WrapSummary }),
  ActionBase.extend({ kind: z.literal("send"), summary: SendSummary }),
  ActionBase.extend({ kind: z.literal("call"), summary: CallSummary }),
  ActionBase.extend({ kind: z.literal("revoke"), summary: RevokeSummary }),
]);
export type PendingAction = z.output<typeof PendingAction>;
export type ActionKind = PendingAction["kind"];
/** The Pending Action schema of one kind. */
export type ActionOf<K extends ActionKind> = Extract<PendingAction, { kind: K }>;
