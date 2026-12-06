import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessStatus, InferenceSource } from "@epu-chain/shared";
import {
  baseEnv,
  EventQueue,
  type LaunchSpec,
  lines,
  probe,
  spawnHarness,
  tail,
  versionAtLeast,
  writeLaunchFiles,
} from "./launch.ts";
import type { HarnessAdapter, HarnessEvent, HarnessRun, StartOptions } from "./types.ts";

/** The version the lockdown was verified with (2026-12-03). */
export const CLAUDE_CODE_MIN_VERSION = "2.1.336";

/** Switches that keep the user's own context out of the session. */
export const CLAUDE_CODE_ENV = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
} as const;

export interface ClaudeCodeOptions {
  command?: string;
  /** HOME for subscription mode: the user's own, so their sign-in works. */
  userHome?: string;
}

/** Build the launch: flags and environment from the design's verified lockdown. */
export function claudeCodeLaunch(o: StartOptions, opts: ClaudeCodeOptions = {}): LaunchSpec {
  const mcpConfig = join(o.sessionDir, "mcp.json");
  const api = o.source.kind === "anthropic-api";
  const args = [
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    mcpConfig,
    "--allowedTools",
    "mcp__epu__*",
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "project",
    "--disable-slash-commands",
    "--system-prompt",
    o.instructions,
  ];
  const env: Record<string, string> = { ...baseEnv(), ...CLAUDE_CODE_ENV };
  const dirs: string[] = [];
  if (api) {
    if (!o.relay) throw new Error("an Anthropic API source needs the relay");
    if (o.source.kind === "anthropic-api") args.push("--model", o.source.model);
    // API mode: no user settings at all, and the key is the session's Relay Token.
    args.push("--bare");
    env.HOME = join(o.stateDir, "home");
    dirs.push(env.HOME);
    env.ANTHROPIC_BASE_URL = o.relay.baseUrl;
    env.ANTHROPIC_API_KEY = o.relay.token;
  } else {
    env.HOME = opts.userHome ?? homedir();
    if (o.source.kind === "subscription" && o.source.model) args.push("--model", o.source.model);
  }
  if (o.resumeId) args.push("--resume", o.resumeId);
  return {
    command: opts.command ?? "claude",
    args,
    env,
    cwd: o.sessionDir,
    dirs,
    files: {
      [mcpConfig]: JSON.stringify({
        mcpServers: { epu: { command: o.mcp.command, args: o.mcp.args, env: o.mcp.env } },
      }),
    },
  };
}

/** Map one stream-json line to Harness events; `onSession` receives the session id. */
export function parseClaudeLine(line: string, onSession: (id: string) => void): HarnessEvent[] {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return [];
  }
  if (typeof msg.session_id === "string") onSession(msg.session_id);
  switch (msg.type) {
    case "stream_event": {
      const e = msg.event as { type?: string; delta?: { type?: string; text?: string } };
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta" && e.delta.text) {
        return [{ type: "text", delta: e.delta.text }];
      }
      return [];
    }
    case "assistant": {
      // Subagent messages carry a parent tool id; only the main thread's calls are placed.
      if (msg.parent_tool_use_id) return [];
      const content = (msg.message as { content?: unknown[] })?.content ?? [];
      return content
        .filter((b): b is { type: "tool_use"; name: string; input: unknown } => {
          return !!b && typeof b === "object" && (b as { type?: string }).type === "tool_use";
        })
        .map((b) => ({ type: "tool_use" as const, name: b.name, input: b.input }));
    }
    case "result": {
      if (msg.is_error) {
        const reason = typeof msg.result === "string" ? msg.result : String(msg.subtype ?? "");
        return [{ type: "error", message: reason || "the turn failed" }, { type: "turn_end" }];
      }
      return [{ type: "turn_end" }];
    }
    default:
      return [];
  }
}

/**
 * The model aliases Claude Code resolves to the latest model of each family (`claude --help`). A
 * subscription plan decides which of them it may use; Claude Code reports a refusal.
 */
export const CLAUDE_CODE_MODELS = ["fable", "opus", "sonnet", "haiku"] as const;

export function claudeCodeAdapter(opts: ClaudeCodeOptions = {}): HarnessAdapter {
  const command = opts.command ?? "claude";
  return {
    id: "claude-code",
    supports: (s: InferenceSource) =>
      (s.kind === "subscription" && s.vendor === "anthropic") || s.kind === "anthropic-api",
    async status(source?: InferenceSource): Promise<HarnessStatus> {
      const env = { ...baseEnv(), HOME: opts.userHome ?? homedir() };
      const out = await probe([command, "--version"], env);
      const version = out ? /(\d+\.\d+\.\d+)/.exec(out)?.[1] : undefined;
      if (!version) return { installed: false, meetsMinimum: false, signedIn: false };
      const meetsMinimum = versionAtLeast(version, CLAUDE_CODE_MIN_VERSION);
      if (source?.kind === "anthropic-api")
        return { installed: true, version, meetsMinimum, signedIn: true };
      // The CLI's own status command; credential files are never read.
      const auth = await probe([command, "auth", "status", "--json"], env);
      let signedIn: boolean | "unknown" = "unknown";
      try {
        if (auth) signedIn = (JSON.parse(auth) as { loggedIn?: unknown }).loggedIn === true;
      } catch {
        signedIn = "unknown";
      }
      return { installed: true, version, meetsMinimum, signedIn };
    },
    models: async () => [...CLAUDE_CODE_MODELS],
    async start(o: StartOptions): Promise<HarnessRun> {
      const spec = claudeCodeLaunch(o, opts);
      await writeLaunchFiles(spec, o.secrets);
      const proc = spawnHarness(spec);
      const stderr = tail(proc.stderr);
      const events = new EventQueue();
      let session: string | undefined = o.resumeId;
      let busy = false;
      let closing = false;
      (async () => {
        for await (const line of lines(proc.stdout)) {
          for (const e of parseClaudeLine(line, (id) => {
            session = id;
          })) {
            if (e.type === "turn_end") busy = false;
            events.push(e);
          }
        }
      })()
        .catch(() => undefined)
        .finally(async () => {
          const code = await proc.exited;
          if (!closing && (busy || code !== 0)) {
            const last = stderr().split("\n").at(-1) ?? "";
            events.push({
              type: "error",
              message: `Claude Code exited (${code})${last ? `: ${last}` : ""}`,
            });
            events.push({ type: "turn_end" });
          }
          events.close();
        });
      const write = (m: unknown) => {
        proc.stdin.write(`${JSON.stringify(m)}\n`);
        proc.stdin.flush();
      };
      return {
        events,
        nativeId: () => session,
        async send(text: string) {
          busy = true;
          write({ type: "user", message: { role: "user", content: text } });
        },
        async interrupt() {
          write({
            type: "control_request",
            request_id: `int_${Date.now()}`,
            request: { subtype: "interrupt" },
          });
        },
        async close() {
          closing = true;
          try {
            proc.stdin.end();
          } catch {
            // already closed
          }
          const timer = setTimeout(() => proc.kill(), 3_000);
          await proc.exited;
          clearTimeout(timer);
        },
      };
    },
  };
}
