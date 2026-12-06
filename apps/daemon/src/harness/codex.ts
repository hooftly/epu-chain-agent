import { join } from "node:path";
import { AppError, CliModel, type HarnessStatus, type InferenceSource } from "@epu-chain/shared";
import {
  assertNoSecrets,
  baseEnv,
  EventQueue,
  type LaunchSpec,
  lines,
  privateDir,
  tail,
  versionAtLeast,
  writeLaunchFiles,
} from "./launch.ts";
import { cliSignIn, parseCodexLogin } from "./sign-in.ts";
import type { HarnessAdapter, HarnessEvent, HarnessRun, StartOptions } from "./types.ts";

export const CODEX_MIN_VERSION = "0.173.0";

/** Codex features that give the model a capability beyond the App's tools (verified on 0.173.0). */
export const CODEX_DISABLED_FEATURES = [
  "shell_tool",
  "unified_exec",
  "apps",
  "browser_use",
  "browser_use_external",
  "in_app_browser",
  "computer_use",
  "image_generation",
  "memories",
  "plugins",
  "hooks",
  "tool_suggest",
  "skill_search",
  "sleep_tool",
  "goals",
] as const;

/** Item types that mean Codex used a capability that should be off. */
const FORBIDDEN_ITEMS = new Set(["command_execution", "file_change", "web_search"]);

export interface CodexOptions {
  command?: string;
  /** App-owned CODEX_HOME: Codex's state and the user's own Codex sign-in. */
  codexHome: string;
  /** App-owned HOME, so Codex never reads the user's real home. */
  userHome: string;
  /** Extra arguments placed before the prompt (tests point Codex at a stub provider). */
  extraArgs?: string[];
  /** Extra environment (tests only). */
  extraEnv?: Record<string, string>;
  /** Skip the runtime lockdown check (tests that run it themselves). */
  skipCheck?: boolean;
  /** The daemon's tool names. Codex offers MCP tools only as a deferred namespace, so the
   * instructions name them. */
  tools?: readonly string[];
}

const toml = (v: string) => JSON.stringify(v);

/** Arguments shared by the first turn and every resumed turn. */
export function codexCommonArgs(mcp?: StartOptions["mcp"]): string[] {
  const args = [
    "--json",
    "--ignore-rules",
    "--skip-git-repo-check",
    // `exec resume` has no --sandbox flag; the config key applies to both.
    "-c",
    'sandbox_mode="read-only"',
    "-c",
    'web_search="disabled"',
    ...CODEX_DISABLED_FEATURES.flatMap((f) => ["--disable", f]),
  ];
  if (mcp) {
    const env = Object.entries(mcp.env)
      .map(([k, v]) => `${k}=${toml(v)}`)
      .join(",");
    args.push(
      "-c",
      `mcp_servers.epu.command=${toml(mcp.command)}`,
      "-c",
      `mcp_servers.epu.args=[${mcp.args.map(toml).join(",")}]`,
      "-c",
      `mcp_servers.epu.env={${env}}`,
    );
  }
  return args;
}

/**
 * One turn: `exec` for the first, `exec resume <thread>` after that. The prompt comes on stdin.
 * A chosen model is named on every turn, since a resumed turn otherwise takes the default.
 */
export function codexLaunch(
  o: {
    sessionDir: string;
    instructions: string;
    mcp?: StartOptions["mcp"];
    source?: InferenceSource;
  },
  opts: CodexOptions,
  threadId?: string,
): LaunchSpec {
  const head = threadId
    ? ["exec", "resume", ...codexCommonArgs(o.mcp)]
    : ["exec", "--sandbox", "read-only", "-C", o.sessionDir, ...codexCommonArgs(o.mcp)];
  const model = o.source?.kind === "subscription" ? o.source.model : undefined;
  const tailArgs = threadId ? [threadId, "-"] : ["-"];
  return {
    command: opts.command ?? "codex",
    args: [...head, ...(model ? ["-m", model] : []), ...(opts.extraArgs ?? []), ...tailArgs],
    env: {
      ...baseEnv(),
      CODEX_HOME: opts.codexHome,
      HOME: opts.userHome,
      ...(opts.extraEnv ?? {}),
    },
    cwd: o.sessionDir,
    // Codex reads AGENTS.md from its working folder.
    files: { [join(o.sessionDir, "AGENTS.md")]: codexInstructions(o.instructions, opts.tools) },
    dirs: [o.sessionDir, opts.codexHome, opts.userHome],
  };
}

/** The App instructions, plus how Codex reaches the daemon's tools. */
export function codexInstructions(instructions: string, tools: readonly string[] = []): string {
  if (tools.length === 0) return instructions;
  const names = tools.map((t) => `\`mcp__epu__${t}\``).join(", ");
  return `${instructions.trimEnd()}

In Codex, call the \`epu\` tools from \`exec\` on the \`tools\` object, for example \`const r = await tools.mcp__epu__get_portfolio({}); text(JSON.stringify(r));\`. They are: ${names}.
`;
}

export interface CodexParseState {
  threadId?: string;
  /** Whether this turn already produced a message, to separate consecutive ones. */
  spoke: boolean;
  ended: boolean;
}

/** Map one line of `codex exec --json` output to Harness events. */
export function parseCodexLine(line: string, st: CodexParseState): HarnessEvent[] {
  let e: {
    type?: string;
    thread_id?: string;
    item?: { type?: string; text?: string; server?: string; tool?: string; arguments?: unknown };
    error?: { message?: string };
    message?: string;
  };
  try {
    e = JSON.parse(line);
  } catch {
    return [];
  }
  switch (e.type) {
    case "thread.started":
      if (e.thread_id) st.threadId = e.thread_id;
      return [];
    case "turn.started":
      st.spoke = false;
      st.ended = false;
      return [];
    case "item.started":
      if (e.item?.type === "mcp_tool_call" && e.item.server === "epu" && e.item.tool) {
        st.spoke = false;
        return [{ type: "tool_use", name: `mcp__epu__${e.item.tool}`, input: e.item.arguments }];
      }
      if (e.item?.type && FORBIDDEN_ITEMS.has(e.item.type))
        return [
          { type: "error", message: `Codex attempted a disabled capability (${e.item.type})` },
        ];
      return [];
    case "item.completed":
      if (e.item?.type === "agent_message" && e.item.text) {
        const delta = st.spoke ? `\n\n${e.item.text}` : e.item.text;
        st.spoke = true;
        return [{ type: "text", delta }];
      }
      return [];
    case "turn.completed":
      st.ended = true;
      return [{ type: "turn_end" }];
    case "turn.failed":
      st.ended = true;
      return [
        { type: "error", message: e.error?.message ?? "the Codex turn failed" },
        { type: "turn_end" },
      ];
    case "error":
      return [{ type: "error", message: e.message ?? "Codex reported an error" }];
    default:
      return [];
  }
}

async function run(
  command: string[],
  env: Record<string, string>,
  timeoutMs = 15_000,
): Promise<{ code: number; out: string; stdout: string } | null> {
  try {
    const proc = Bun.spawn(command, { env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    clearTimeout(timer);
    return { code: await proc.exited, out: `${out}\n${err}`, stdout: out };
  } catch {
    return null;
  }
}

/**
 * The models Codex lists for picking, best first, from `codex debug models`: its catalog, which it
 * refreshes for the signed-in account. Hidden entries are left out, and so is anything that is not
 * a plain model name.
 */
export function codexModels(catalog: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(catalog);
  } catch {
    return [];
  }
  const list = (parsed as { models?: unknown })?.models;
  if (!Array.isArray(list)) return [];
  return list
    .flatMap((m: { slug?: unknown; visibility?: unknown; priority?: unknown }) =>
      typeof m?.slug === "string" && m.visibility === "list" && CliModel.safeParse(m.slug).success
        ? [{ slug: m.slug, priority: typeof m.priority === "number" ? m.priority : 1e9 }]
        : [],
    )
    .sort((a, b) => a.priority - b.priority)
    .map((m) => m.slug)
    .filter((s, i, all) => all.indexOf(s) === i);
}

/** Check a Codex version, with a model the owner picked or else Codex's default. */
export type LockdownCheck = (
  version: string,
  model?: string,
) => Promise<{ ok: true } | { ok: false; why: string }>;

export function codexAdapter(opts: CodexOptions & { check?: LockdownCheck }): HarnessAdapter {
  const command = opts.command ?? "codex";
  const env = () => ({
    ...baseEnv(),
    CODEX_HOME: opts.codexHome,
    HOME: opts.userHome,
    ...(opts.extraEnv ?? {}),
  });
  const checks = new Map<string, ReturnType<LockdownCheck>>();
  /** Settled checks: whether each version and model held. */
  const held = new Map<string, boolean>();
  const checkKey = (version: string, model?: string) => `${version} ${model ?? ""}`;
  // Once per version and model: a model's catalog entry decides which tools Codex offers it.
  const lockdown = (version: string, model?: string) => {
    if (opts.skipCheck || !opts.check) return Promise.resolve({ ok: true as const });
    const key = checkKey(version, model);
    let c = checks.get(key);
    if (!c) {
      c = opts.check(version, model).catch((e: unknown) => ({
        ok: false as const,
        why: e instanceof Error ? e.message : String(e),
      }));
      checks.set(key, c);
      void c.then((r) => held.set(key, r.ok));
    }
    return c;
  };
  // Listed models are checked one at a time in the background, each once per version, so the list
  // can leave out those that fail without the owner waiting for every check.
  let sweeping = false;
  const sweep = (version: string, models: string[]) => {
    if (opts.skipCheck || !opts.check || sweeping) return;
    sweeping = true;
    void (async () => {
      for (const m of models) await lockdown(version, m);
    })().finally(() => {
      sweeping = false;
    });
  };
  const version = async () => {
    await privateDir(opts.codexHome);
    await privateDir(opts.userHome);
    const v = await run([command, "--version"], env());
    return v && v.code === 0 ? /(\d+\.\d+\.\d+)/.exec(v.out)?.[1] : undefined;
  };
  // The catalog changes rarely; ask Codex at most every ten minutes.
  let catalog: { at: number; models: string[] } | null = null;

  // Codex's own login, in the App's Codex home. The Daemon's environment has no display, so Codex
  // prints its link instead of opening a browser, and the UI shows it.
  const signIn = cliSignIn({
    name: "Codex",
    command: (method) => [command, "login", ...(method === "device" ? ["--device-auth"] : [])],
    env,
    parse: parseCodexLogin,
    prepare: () => Promise.all([privateDir(opts.codexHome), privateDir(opts.userHome)]),
  });

  return {
    id: "codex",
    signIn,
    supports: (s: InferenceSource) => s.kind === "subscription" && s.vendor === "openai",
    async status(): Promise<HarnessStatus> {
      const v = await version();
      if (!v) return { installed: false, meetsMinimum: false, signedIn: false };
      const meetsMinimum = versionAtLeast(v, CODEX_MIN_VERSION);
      // Codex's own status command; its credential files are never read.
      const login = await run([command, "login", "status"], env());
      const signedIn = login ? login.code === 0 : "unknown";
      if (!meetsMinimum) return { installed: true, version: v, meetsMinimum, signedIn };
      const check = await lockdown(v);
      return {
        installed: true,
        version: v,
        meetsMinimum,
        signedIn,
        lockdown: check.ok ? "verified" : "failed",
      };
    },
    async models(): Promise<string[]> {
      const v = await version();
      if (!v) return [];
      if (!catalog || Date.now() - catalog.at >= 600_000) {
        const out = await run([command, "debug", "models"], env());
        const models = out?.code === 0 ? codexModels(out.stdout) : [];
        catalog = models.length ? { at: Date.now(), models } : null;
      }
      const models = catalog?.models ?? [];
      sweep(v, models);
      // A model whose check failed is not offered; one still being checked is, and its start waits.
      return models.filter((m) => held.get(checkKey(v, m)) !== false);
    },
    async start(o: StartOptions): Promise<HarnessRun> {
      const v = await version();
      if (!v || !versionAtLeast(v, CODEX_MIN_VERSION))
        throw new AppError("BadRequest", `Codex ${CODEX_MIN_VERSION} or later is required`);
      const model = o.source.kind === "subscription" ? o.source.model : undefined;
      const check = await lockdown(v, model);
      if (!check.ok)
        throw new AppError(
          "BadRequest",
          `Codex is disabled${model ? ` with ${model}` : ""}: its subagents or tools are not restricted (${check.why})`,
        );
      const events = new EventQueue();
      const st: CodexParseState = { threadId: o.resumeId, spoke: false, ended: false };
      let proc: ReturnType<typeof Bun.spawn> | null = null;
      // Settles once a turn's process has exited and its output is handled.
      let finished: Promise<void> = Promise.resolve();
      let closing = false;

      const turn = async (text: string) => {
        const spec = codexLaunch(o, opts, st.threadId);
        assertNoSecrets(spec, o.secrets);
        await writeLaunchFiles(spec, o.secrets);
        const p = Bun.spawn([spec.command, ...spec.args], {
          cwd: spec.cwd,
          env: spec.env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        proc = p;
        p.stdin.write(text);
        p.stdin.end();
        const stderr = tail(p.stderr);
        st.ended = false;
        finished = (async () => {
          for await (const line of lines(p.stdout)) {
            for (const e of parseCodexLine(line, st)) {
              events.push(e);
              if (e.type === "error" && e.message.startsWith("Codex attempted")) p.kill();
            }
          }
        })()
          .catch(() => undefined)
          .finally(async () => {
            const code = await p.exited;
            if (proc === p) proc = null;
            if (!st.ended) {
              if (!closing) {
                const last = stderr()
                  .split("\n")
                  .filter((l) => !/PATH aliases/.test(l))
                  .at(-1);
                if (code !== 0)
                  events.push({
                    type: "error",
                    message: `Codex exited (${code})${last ? `: ${last}` : ""}`,
                  });
              }
              st.ended = true;
              events.push({ type: "turn_end" });
            }
            if (closing) events.close();
          });
      };

      return {
        events,
        nativeId: () => st.threadId,
        async send(text: string) {
          // Codex reports the end of a turn just before its process exits.
          if (proc && !st.ended) throw new AppError("BadRequest", "Codex is still answering");
          await finished;
          await turn(text);
        },
        async interrupt() {
          proc?.kill("SIGINT");
        },
        async close() {
          closing = true;
          const p = proc;
          if (!p) {
            events.close();
            return;
          }
          p.kill("SIGINT");
          const timer = setTimeout(() => p.kill(), 3_000);
          await p.exited;
          clearTimeout(timer);
        },
      };
    },
  };
}
