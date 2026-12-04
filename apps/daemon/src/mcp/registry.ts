import { randomBytes } from "node:crypto";
import { AppError, type ToolRecord, toJson } from "@epu-chain/shared";
import type { z } from "zod";
import type { App } from "../app.ts";

/**
 * What a tool may do. `read` looks, `prepare` builds a Pending Action for the owner or Autopilot to
 * decide on, and `tighten` can only make the Policy stricter. No tier approves or signs.
 */
export type ToolTier = "read" | "prepare" | "tighten";
export const TOOL_TIERS: readonly ToolTier[] = ["read", "prepare", "tighten"];

export interface ToolContext {
  app: App;
  sessionId: string;
  conversationId: string;
}

export interface ToolResult {
  /** A short summary for the model. */
  text: string;
  /** What the UI renders, stored in the Tool record. */
  data: unknown;
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  tier: ToolTier;
  description: string;
  input: S;
  handler: (ctx: ToolContext, input: z.output<S>) => Promise<ToolResult>;
}

export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool {
  return tool as unknown as Tool;
}

export type ToolOutcome =
  | { ok: true; text: string; record: ToolRecord }
  | { ok: false; text: string; record: ToolRecord };

export const SEALED_MESSAGE =
  "The wallet app is sealed: the owner must sign in to the app before any tool works.";

/** Compact JSON for the model: bigints as strings, no indentation. */
export function summary(value: unknown): string {
  return toJson(value);
}

/**
 * Run one tool call for a session. Every call, successful or not, is stored as a Tool record and
 * announced to the UI. Error text never carries a vault value.
 */
export async function callTool(
  ctx: ToolContext,
  tools: readonly Tool[],
  name: string,
  args: unknown,
): Promise<ToolOutcome> {
  const { app } = ctx;
  const startedAt = Date.now();
  const base = {
    id: `tr_${randomBytes(9).toString("base64url")}`,
    sessionId: ctx.sessionId,
    conversationId: ctx.conversationId,
    tool: name,
    input: args ?? {},
    startedAt,
  };
  let outcome: ToolOutcome;
  try {
    const tool = tools.find((t) => t.name === name);
    if (!tool) throw new AppError("BadRequest", `unknown tool "${name}"`);
    if (app.wallet.state === "sealed") throw new AppError("Sealed", SEALED_MESSAGE);
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AppError(
        "BadRequest",
        `invalid input${issue?.path.length ? ` at ${issue.path.join(".")}` : ""}: ${issue?.message ?? "rejected"}`,
      );
    }
    const result = await tool.handler(ctx, parsed.data);
    const text = app.redactText(result.text);
    outcome = {
      ok: true,
      text,
      record: { ...base, status: "ok", data: result.data, finishedAt: Date.now() },
    };
  } catch (e) {
    const message = e instanceof AppError ? app.redactText(e.message) : app.errorText(e);
    outcome = {
      ok: false,
      text: message,
      record: { ...base, status: "error", data: null, error: message, finishedAt: Date.now() },
    };
  }
  try {
    app.store.putToolRecord(outcome.record);
  } catch {
    // The result held a vault value: store and return only that it was withheld.
    const error = "the result was withheld because it contained a secret value";
    outcome = {
      ok: false,
      text: error,
      record: { ...outcome.record, input: {}, status: "error", data: null, error },
    };
    app.store.putToolRecord(outcome.record);
  }
  app.emit({ type: "tool", record: outcome.record });
  return outcome;
}
