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
export const OMP_MIN_VERSION = "19.4.1";
/** The provider name OMP knows the relay by. */
export const OMP_PROVIDER = "epu-relay";

/** OMP registers MCP tools as `mcp__<server>_<tool>`, and sends only those named in --tools. */
export const ompToolName = (tool: string) => `mcp__epu_${tool}`;

export interface OmpOptions {
  command?: string;
  /** Tool names to enable, without the MCP prefix. */
  tools: readonly string[];
}

/**
 * Build the launch. OMP runs from an App-owned agent folder and HOME for this conversation, so it
 * never sees the user's own OMP sign-ins, skills or logs. Model traffic goes to the relay.
 */
export function ompLaunch(o: StartOptions, opts: OmpOptions): LaunchSpec {
  if (o.source.kind !== "openai-compatible")
    throw new Error("OMP serves OpenAI-compatible sources");
  if (!o.relay) throw new Error("an OpenAI-compatible source needs the relay");
  const agentDir = join(o.stateDir, "agent");
  const home = join(o.stateDir, "home");
  const overlay = join(o.sessionDir, "omp-config.yml");
  const model = o.source.model;
  // JSON is valid YAML, and quoting every value keeps user-chosen names inert.
  const models = {
    providers: {
      [OMP_PROVIDER]: {
        baseUrl: o.relay.baseUrl,
        api: "openai-completions",
        apiKey: o.relay.token,
        models: [
          {
            id: model,
            name: model,
            reasoning: false,
            input: ["text"],
            contextWindow: 32_000,
            maxTokens: 4_096,
          },
        ],
      },
    },
  };
  const mcp = {
    mcpServers: {
      epu: {
        command: o.mcp.command,
        args: o.mcp.args,
        env: o.mcp.env,
        timeout: 10_000,
        enabled: true,
      },
    },
  };
  const args = [
    "--mode",
    "rpc",
    "--no-ui",
    "--no-title",
    "--offline",
    "--no-skills",
    "--no-extensions",
    "--no-rules",
    "--no-context-files",
    "--no-lsp",
    "--cwd",
    o.sessionDir,
    "--model",
    `${OMP_PROVIDER}/${model}`,
    "--tools",
    opts.tools.map(ompToolName).join(","),
    "--system-prompt",
    o.instructions,
    "--config",
    overlay,
  ];
  if (o.resumeId) args.push("--resume", o.resumeId);
  return {
    command: opts.command ?? "omp",
    args,
    env: { ...baseEnv(), HOME: home, PI_CODING_AGENT_DIR: agentDir },
    cwd: o.sessionDir,
    dirs: [agentDir, home],
    files: {
      [join(agentDir, "models.yml")]: `${JSON.stringify(models, null, 2)}\n`,
      [join(agentDir, "mcp.json")]: JSON.stringify(mcp),
      [overlay]: `${JSON.stringify({ mcp: { startupTimeoutMs: 10_000, shared: false } })}\n`,
    },
  };
}

export interface OmpLineResult {
  events: HarnessEvent[];
  ready?: boolean;
  sessionId?: string;
}

/** Map one RPC line to Harness events. */
export function parseOmpLine(line: string): OmpLineResult {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return { events: [] };
  }
  switch (msg.type) {
    case "ready":
      return { events: [], ready: true };
    case "message_update": {
      const e = msg.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (e?.type === "text_delta" && e.delta)
        return { events: [{ type: "text", delta: e.delta }] };
      return { events: [] };
    }
    case "tool_execution_start":
      return {
        events: [{ type: "tool_use", name: String(msg.toolName ?? ""), input: msg.args ?? {} }],
      };
    case "message_end": {
      const m = msg.message as { role?: string; stopReason?: string; errorMessage?: string };
      if (m?.role === "assistant" && (m.stopReason === "error" || m.errorMessage)) {
        return {
          events: [{ type: "error", message: m.errorMessage ?? "the model request failed" }],
        };
      }
      return { events: [] };
    }
    case "agent_end":
      return { events: [{ type: "turn_end" }] };
    case "response": {
      const data = msg.data as { sessionId?: unknown } | undefined;
      if (msg.command === "get_state" && typeof data?.sessionId === "string") {
        return { events: [], sessionId: data.sessionId };
      }
      if (msg.success === false && msg.command === "prompt") {
        const message = typeof msg.error === "string" ? msg.error : "the prompt was refused";
        return { events: [{ type: "error", message }, { type: "turn_end" }] };
      }
      return { events: [] };
    }
    default:
      return { events: [] };
  }
}

export function ompAdapter(opts: OmpOptions): HarnessAdapter {
  const command = opts.command ?? "omp";
  return {
    id: "omp",
    supports: (s: InferenceSource) => s.kind === "openai-compatible",
    async status(): Promise<HarnessStatus> {
      const out = await probe([command, "--version"], baseEnv());
      const version = out ? /(\d+\.\d+\.\d+)/.exec(out)?.[1] : undefined;
      if (!version) return { installed: false, meetsMinimum: false, signedIn: false };
      // OMP needs no sign-in here: its only provider is the relay.
      return {
        installed: true,
        version,
        meetsMinimum: versionAtLeast(version, OMP_MIN_VERSION),
        signedIn: true,
      };
    },
    async start(o: StartOptions): Promise<HarnessRun> {
      const spec = ompLaunch(o, opts);
      await writeLaunchFiles(spec, o.secrets);
      const proc = spawnHarness(spec);
      const stderr = tail(proc.stderr);
      const events = new EventQueue();
      let session: string | undefined = o.resumeId;
      let busy = false;
      let closing = false;
      let markReady: () => void = () => undefined;
      const ready = new Promise<void>((resolve) => {
        markReady = resolve;
      });
      const write = (m: unknown) => {
        proc.stdin.write(`${JSON.stringify(m)}\n`);
        proc.stdin.flush();
      };
      (async () => {
        for await (const line of lines(proc.stdout)) {
          const r = parseOmpLine(line);
          if (r.ready) {
            markReady();
            write({ type: "get_state" });
          }
          if (r.sessionId) session = r.sessionId;
          for (const e of r.events) {
            if (e.type === "turn_end") busy = false;
            events.push(e);
          }
        }
      })()
        .catch(() => undefined)
        .finally(async () => {
          const code = await proc.exited;
          markReady();
          if (!closing && (busy || code !== 0)) {
            const last = stderr().split("\n").at(-1) ?? "";
            events.push({
              type: "error",
              message: `OMP exited (${code})${last ? `: ${last}` : ""}`,
            });
            events.push({ type: "turn_end" });
          }
          events.close();
        });
      return {
        events,
        nativeId: () => session,
        async send(text: string) {
          await ready;
          busy = true;
          write({ type: "prompt", message: text });
        },
        async interrupt() {
          write({ type: "abort" });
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
