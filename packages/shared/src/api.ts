import { z } from "zod";
import { InferenceSource } from "./harness.ts";
import { ApprovalMode } from "./policy.ts";
import { Address } from "./primitives.ts";

export const WalletState = z.enum(["sealed", "locked", "unlocked"]);
export type WalletState = z.output<typeof WalletState>;

export const StatusResponse = z.object({
  wallet: WalletState,
  approvalMode: ApprovalMode.nullable(),
  paused: z.boolean(),
  activeProfile: z.object({ id: z.string(), chainId: z.number(), fork: z.boolean() }).nullable(),
  account: Address.nullable(),
  pendingApprovals: z.number().int().nonnegative(),
});
export type StatusResponse = z.output<typeof StatusResponse>;

export const ConversationCreateRequest = z.object({ source: InferenceSource });
export const MessageSendRequest = z.object({ text: z.string().min(1).max(20_000) });
