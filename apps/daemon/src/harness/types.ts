import type { HarnessId, HarnessStatus, InferenceSource } from "@epu-chain/shared";
import type { SignIn } from "./sign-in.ts";

/** What a Harness reports while it works on a turn. */
export type HarnessEvent =
  | { type: "text"; delta: string }
  /** Used only to place the Daemon's own Tool record in the transcript. */
  | { type: "tool_use"; name: string; input: unknown }
  | { type: "turn_end" }
  | { type: "error"; message: string };

export interface StartOptions {
  /** The session's private working folder (0700), rewritten at every launch. */
  sessionDir: string;
  /** App-owned storage for this conversation, kept between launches (OMP and Codex homes). */
  stateDir: string;
  source: InferenceSource;
  instructions: string;
  /** How the Harness starts the MCP shim. */
  mcp: { command: string; args: string[]; env: Record<string, string> };
  /** Set when the source's traffic goes through the model relay. */
  relay?: { baseUrl: string; token: string };
  /** The Harness's own session id, to continue an earlier conversation. */
  resumeId?: string;
  /** Vault values; the launch is refused if any appears in arguments, environment or files. */
  secrets: readonly string[];
}

export interface HarnessRun {
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  /** The Harness's own session id, once known; stored for resuming after a restart. */
  nativeId(): string | undefined;
  events: AsyncIterable<HarnessEvent>;
}

export interface HarnessAdapter {
  id: HarnessId;
  supports(source: InferenceSource): boolean;
  status(source?: InferenceSource): Promise<HarnessStatus>;
  start(o: StartOptions): Promise<HarnessRun>;
  /** Models a subscription conversation may pick; empty when the CLI cannot say. */
  models?(): Promise<string[]>;
  /** The CLI's own sign-in, when the owner can start it from the app (Req 7.8). */
  signIn?: SignIn;
}
