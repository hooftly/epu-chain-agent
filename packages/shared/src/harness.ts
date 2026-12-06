import { z } from "zod";

export const HarnessId = z.enum(["claude-code", "codex", "omp"]);
export type HarnessId = z.output<typeof HarnessId>;

/**
 * A model a CLI is started with, passed as one argument: letters and digits first, so it can never
 * read as one of the CLI's options.
 */
export const CliModel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,99}$/);

/** Where a Harness gets its model. */
export const InferenceSource = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("subscription"),
    vendor: z.enum(["anthropic", "openai"]),
    /** The model the CLI runs; without one, the CLI's own default. */
    model: CliModel.optional(),
  }),
  z.object({ kind: z.literal("anthropic-api"), model: z.string().min(1) }),
  z.object({
    kind: z.literal("openai-compatible"),
    sourceId: z.string().regex(/^[a-z0-9-]+$/),
    baseUrl: z.url(),
    model: z.string().min(1),
    hasKey: z.boolean(),
  }),
]);
export type InferenceSource = z.output<typeof InferenceSource>;

/** The Harness that serves each kind of Inference Source (Requirement 6). */
export function harnessFor(source: InferenceSource): HarnessId {
  switch (source.kind) {
    case "subscription":
      return source.vendor === "anthropic" ? "claude-code" : "codex";
    case "anthropic-api":
      return "claude-code";
    case "openai-compatible":
      return "omp";
  }
}

export const HarnessStatus = z.object({
  installed: z.boolean(),
  version: z.string().optional(),
  meetsMinimum: z.boolean(),
  signedIn: z.union([z.boolean(), z.literal("unknown")]),
  /** For Harnesses the App checks at runtime (Codex): whether its lockdown held. */
  lockdown: z.enum(["verified", "failed"]).optional(),
});
export type HarnessStatus = z.output<typeof HarnessStatus>;

/**
 * How the owner finishes a CLI sign-in started from the app (Req 7.8): in a browser on this
 * computer, or by entering a one-time code on the vendor's page from any device.
 */
export const SignInMethod = z.enum(["browser", "device"]);
export type SignInMethod = z.output<typeof SignInMethod>;
export const SignInRequest = z.object({ method: SignInMethod });

/** A sign-in the app started with the CLI's own login command. */
export type SignInState =
  | { state: "none" }
  /** The CLI printed its sign-in link (and, for `device`, a one-time code) and is waiting. */
  | { state: "waiting"; method: SignInMethod; url: string; code?: string; expiresAt: number }
  | { state: "done" }
  | { state: "failed"; reason: string };

export const ConnectionUnavailableReason = z.enum([
  "notInstalled",
  "belowMinimumVersion",
  "notSignedIn",
  "endpointUnreachable",
  "keyRejected",
  "keyMissing",
  "lockdownFailed",
  "restrictionsNotInherited",
]);
export type ConnectionUnavailableReason = z.output<typeof ConnectionUnavailableReason>;

export const Conversation = z.object({
  id: z.string(),
  title: z.string(),
  harness: HarnessId,
  source: InferenceSource,
  nativeId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Conversation = z.output<typeof Conversation>;

export const ChatMessage = z.object({
  id: z.string(),
  conversationId: z.string(),
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  createdAt: z.number().int(),
});
export type ChatMessage = z.output<typeof ChatMessage>;

/** An OpenAI-compatible endpoint the owner added; its key, if any, is the `openai.<id>.apiKey` Secret. */
export const OpenAICompatibleEndpoint = z.object({
  sourceId: z.string().regex(/^[a-z0-9-]+$/),
  label: z.string().min(1).max(60),
  baseUrl: z.url({ protocol: /^https?$/ }),
});
export type OpenAICompatibleEndpoint = z.output<typeof OpenAICompatibleEndpoint>;

/** A way to run a conversation, with whether it can be used now and why not. */
export const ModelConnection = z.object({
  id: z.string(),
  label: z.string(),
  harness: HarnessId,
  source: InferenceSource,
  available: z.boolean(),
  reason: ConnectionUnavailableReason.optional(),
  status: HarnessStatus.optional(),
  models: z.array(z.string()).optional(),
  /** Not signed in, and the owner can start the CLI's own sign-in from the app (Req 7.8). */
  canSignIn: z.boolean().optional(),
});
export type ModelConnection = z.output<typeof ModelConnection>;

/** A model server found on this computer at its usual port, with the models it lists. */
export interface LocalModelServer {
  name: string;
  baseUrl: string;
  models: string[];
  /** The endpoint already saved for this address, if the owner added it. */
  sourceId: string | null;
}

/** What the Daemon found when it looked for model servers on this computer (Req 6.9). */
export interface LocalModels {
  /** OMP, which runs conversations on these servers; null when this build has no OMP adapter. */
  omp: { installed: boolean; version?: string; meetsMinimum: boolean } | null;
  servers: LocalModelServer[];
  /** Every server and port looked at, so the owner can see where nothing answered. */
  looked: { name: string; port: number }[];
}
