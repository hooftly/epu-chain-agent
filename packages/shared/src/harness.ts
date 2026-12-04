import { z } from "zod";

export const HarnessId = z.enum(["claude-code", "codex", "omp"]);
export type HarnessId = z.output<typeof HarnessId>;

/** Where a Harness gets its model. */
export const InferenceSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("subscription"), vendor: z.enum(["anthropic", "openai"]) }),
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
});
export type HarnessStatus = z.output<typeof HarnessStatus>;

export const ConnectionUnavailableReason = z.enum([
  "notInstalled",
  "belowMinimumVersion",
  "notSignedIn",
  "endpointUnreachable",
  "keyRejected",
  "restrictionsNotInherited",
]);
export type ConnectionUnavailableReason = z.output<typeof ConnectionUnavailableReason>;
