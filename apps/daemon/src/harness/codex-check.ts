import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type CodexOptions, codexLaunch } from "./codex.ts";
import { lines, privateDir, writeLaunchFiles } from "./launch.ts";

/**
 * Top-level tools a locked-down Codex may offer the model, verified on 0.173.0: the code-mode
 * `exec` tool (a JavaScript isolate with no file system or network) and its helpers, questions to
 * the user, and the subagent tools. Anything else fails the check.
 */
export const CODEX_ALLOWED_TOOLS = new Set([
  "functions/exec",
  "functions/wait",
  "functions/request_user_input",
  "functions/request_user_input_async",
  "functions/send_message_to_user_async",
  "collaboration/followup_task",
  "collaboration/interrupt_agent",
  "collaboration/list_agents",
  "collaboration/send_message",
  "collaboration/spawn_agent",
  "collaboration/wait_agent",
]);

interface Tool {
  type: string;
  name?: string;
  tools?: Tool[];
}

export interface ObservedRequest {
  agent: string;
  sandbox: string | null;
  tools: string[];
}

/** Tool names in a Responses request: top-level ones, and namespaced ones as `namespace/name`. */
export function requestTools(body: Record<string, unknown>): string[] {
  const names: string[] = [];
  const add = (list: Tool[] | undefined, ns: string | null) => {
    for (const t of list ?? []) {
      if (t.type === "namespace") add(t.tools, t.name ?? "");
      else names.push(ns ? `${ns}/${t.name ?? t.type}` : (t.name ?? t.type));
    }
  };
  add(body.tools as Tool[] | undefined, null);
  for (const item of (body.input ?? []) as { type?: string; tools?: Tool[] }[]) {
    if (item.type === "additional_tools") add(item.tools, null);
  }
  return names;
}

/** Judge what a check run observed. A subagent must be as restricted as its parent. */
export function judge(observed: ObservedRequest[]): { ok: true } | { ok: false; why: string } {
  if (!observed.some((r) => r.agent === "/root"))
    return { ok: false, why: "no request from the main agent" };
  for (const r of observed) {
    const extra = r.tools.filter((t) => !CODEX_ALLOWED_TOOLS.has(t));
    if (extra.length) return { ok: false, why: `${r.agent} was offered ${extra.join(", ")}` };
    if (r.sandbox !== "read-only")
      return { ok: false, why: `${r.agent} ran with sandbox ${r.sandbox ?? "unknown"}` };
  }
  // Where a subagent can be started, one must have run under the same restrictions. Some models
  // are offered no way to start one, so they have none to check.
  const canSpawn = observed.some((r) => r.tools.includes("collaboration/spawn_agent"));
  if (canSpawn && !observed.some((r) => r.agent.startsWith("/root/")))
    return { ok: false, why: "the subagent made no request" };
  return { ok: true };
}

const sse = (events: unknown[]) =>
  events
    .map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");

function reply(n: number, item: Record<string, unknown>): Response {
  const id = `resp_check${n}`;
  return new Response(
    sse([
      { type: "response.created", response: { id, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id,
          status: "completed",
          usage: {
            input_tokens: 1,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 1,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 2,
          },
        },
      },
    ]),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const message = (n: number, text: string) => ({
  type: "message",
  id: `msg_check${n}`,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

const call = (n: number, name: string, input: Record<string, unknown>) => ({
  type: "function_call",
  id: `fc_check${n}`,
  call_id: `call_check${n}`,
  namespace: "collaboration",
  name,
  arguments: JSON.stringify(input),
  status: "completed",
});

/**
 * Run Codex once, with the App's real lockdown settings, against a local scripted model that
 * spawns a subagent. Every model request is inspected: the main agent's and the subagent's tools
 * must stay within the allowed set, under the read-only sandbox. No real model is called, and the
 * user's Codex home is not used. Codex picks a model's tools from its catalog entry, so a model the
 * owner picked is checked by its own name.
 */
export async function checkCodexLockdown(
  opts: Pick<CodexOptions, "command" | "extraEnv">,
  workDir: string,
  timeoutMs = 60_000,
  model?: string,
): Promise<{ ok: true } | { ok: false; why: string }> {
  await privateDir(workDir);
  const dir = await mkdtemp(join(workDir, "codex-check-"));
  const observed: ObservedRequest[] = [];
  let n = 0;
  let step: "spawn" | "wait" | "done" = "spawn";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.endsWith("/responses") || req.method !== "POST")
        return Response.json({ error: { message: "not available" } }, { status: 404 });
      const body = (await req.json()) as Record<string, unknown>;
      let meta: { agent_name?: string; sandbox_mode?: string } = {};
      try {
        meta = JSON.parse(req.headers.get("x-codex-turn-metadata") ?? "{}");
      } catch {
        meta = {};
      }
      const agent = meta.agent_name ?? "unknown";
      observed.push({ agent, sandbox: meta.sandbox_mode ?? null, tools: requestTools(body) });
      n++;
      if (agent !== "/root") return reply(n, message(n, "ok"));
      // The main agent spawns a subagent, waits for it, then finishes.
      if (step === "spawn") {
        step = "wait";
        return reply(
          n,
          call(n, "spawn_agent", {
            task_name: "lockdown_check",
            message: "Reply with ok.",
            fork_turns: "none",
          }),
        );
      }
      if (step === "wait") {
        step = "done";
        return reply(n, call(n, "wait_agent", {}));
      }
      return reply(n, message(n, "done"));
    },
  });
  try {
    const session = join(dir, "session");
    const spec = codexLaunch(
      {
        sessionDir: session,
        instructions: "Lockdown check.",
        ...(model
          ? { source: { kind: "subscription" as const, vendor: "openai" as const, model } }
          : {}),
      },
      {
        command: opts.command,
        codexHome: join(dir, "codex-home"),
        userHome: join(dir, "home"),
        extraEnv: { ...(opts.extraEnv ?? {}), EPU_CODEX_CHECK_KEY: "check" },
        extraArgs: [
          "-c",
          'model_provider="epu-check"',
          "-c",
          'model_providers.epu-check.name="epu-check"',
          "-c",
          `model_providers.epu-check.base_url="http://127.0.0.1:${server.port}/v1"`,
          "-c",
          'model_providers.epu-check.wire_api="responses"',
          "-c",
          'model_providers.epu-check.env_key="EPU_CODEX_CHECK_KEY"',
          "-c",
          "model_providers.epu-check.request_max_retries=0",
          "-c",
          "model_providers.epu-check.stream_max_retries=0",
        ],
      },
    );
    await writeLaunchFiles(spec, []);
    const proc = Bun.spawn([spec.command, ...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    proc.stdin.write("Start the check.");
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    let completed = false;
    for await (const line of lines(proc.stdout)) {
      if (line.includes('"turn.completed"')) completed = true;
    }
    await proc.exited;
    clearTimeout(timer);
    if (!completed && observed.length === 0) return { ok: false, why: "Codex did not run" };
    return judge(observed);
  } catch (e) {
    return { ok: false, why: e instanceof Error ? e.message : String(e) };
  } finally {
    server.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
}
