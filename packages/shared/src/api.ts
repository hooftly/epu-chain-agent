import { z } from "zod";
import { ChainProfile } from "./chain.ts";
import { InferenceSource } from "./harness.ts";
import { ApprovalMode, Policy } from "./policy.ts";
import { Address, Hex } from "./primitives.ts";

const Password = z.string().min(1, { message: "password required" });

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

export const LoginRequest = z.object({ password: Password });
export const LoginResponse = z.object({ ownerToken: z.string() });
export const UnlockRequest = z.object({
  password: Password,
  minutes: z.number().int().positive().optional(),
});
export const ResumeRequest = z.object({ password: Password });
export const PolicyUpdateRequest = z.object({ policy: Policy, password: Password.optional() });
export const ApproveRequest = z.object({ password: Password.optional() });

export const SecretPutRequest = z.object({ value: z.string().min(1) });
export const SecretGetResponse = z.object({ set: z.boolean(), hint: z.string().nullable() });

export const KeystoreCreateRequest = z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  password: Password,
  forkOnly: z.boolean().default(false),
});
export const KeystoreImportKeyRequest = z.object({
  name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
  password: Password,
  privateKey: Hex.refine((v) => v.length === 66, { message: "expected a 32-byte private key" }),
});
export const KeystoreSummary = z.object({
  name: z.string(),
  address: Address,
  forkOnly: z.boolean(),
  active: z.boolean(),
});

export const ChainsPutRequest = z.object({
  profiles: z.array(ChainProfile),
  password: Password.optional(),
});

export const ConversationCreateRequest = z.object({ source: InferenceSource });
export const MessageSendRequest = z.object({ text: z.string().min(1).max(20_000) });

export const ErrorResponse = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
