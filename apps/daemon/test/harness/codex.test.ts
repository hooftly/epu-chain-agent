import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppEvent } from "../../src/app.ts";
import { codexAdapter, codexLaunch, codexModels, parseCodexLine } from "../../src/harness/codex.ts";
import { checkCodexLockdown, judge } from "../../src/harness/codex-check.ts";
import type { StartOptions } from "../../src/harness/types.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";
import { type ModelStub, type StubTurn, startModelStub } from "./model-stub.ts";

const codex = Bun.which("codex");
const CANARY = "CANARY-CODEX-USER-FILES-7f3a";

describe("Codex launch and parsing", () => {
  test("the first turn and a resumed turn keep the lockdown flags; the prompt goes on stdin", () => {
    const o = {
      sessionDir: "/s",
      instructions: "rules",
      mcp: {
        command: "/bun",
        args: ["/shim.js"],
        env: { EPU_MCP_URL: "u", EPU_SESSION_TOKEN: "t" },
      },
    };
    const home = { codexHome: "/ch", userHome: "/uh" };
    const first = codexLaunch(o, home);
    const again = codexLaunch(o, home, "thread-1");
    for (const spec of [first, again]) {
      expect(spec.args).toContain('sandbox_mode="read-only"');
      expect(spec.args).toContain('web_search="disabled"');
      expect(spec.args.join(" ")).toContain("--disable shell_tool");
      expect(spec.args.join(" ")).toContain("--disable unified_exec");
      expect(spec.args).toContain('mcp_servers.epu.command="/bun"');
      expect(spec.args.at(-1)).toBe("-");
      expect(spec.env.CODEX_HOME).toBe("/ch");
      expect(spec.env.HOME).toBe("/uh");
      expect(spec.cwd).toBe("/s");
      expect(spec.files["/s/AGENTS.md"]).toBe("rules");
    }
    expect(first.args.slice(0, 5)).toEqual(["exec", "--sandbox", "read-only", "-C", "/s"]);
    expect(again.args.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(again.args.at(-2)).toBe("thread-1");
  });

  test("a chosen model is named on the first turn and every resumed turn", () => {
    const o = {
      sessionDir: "/s",
      instructions: "rules",
      source: { kind: "subscription" as const, vendor: "openai" as const, model: "gpt-6.2-sol" },
    };
    const home = { codexHome: "/ch", userHome: "/uh" };
    for (const spec of [codexLaunch(o, home), codexLaunch(o, home, "thread-1")]) {
      expect(spec.args[spec.args.indexOf("-m") + 1]).toBe("gpt-6.2-sol");
      expect(spec.args.at(-1)).toBe("-");
    }
    const plain = { ...o, source: { kind: "subscription" as const, vendor: "openai" as const } };
    expect(codexLaunch(plain, home).args).not.toContain("-m");
    expect(codexLaunch(plain, home, "thread-1").args).not.toContain("-m");
  });

  test("the model catalog lists visible models best first, and nothing that is not a name", () => {
    const catalog = JSON.stringify({
      models: [
        { slug: "gpt-b", visibility: "list", priority: 2 },
        { slug: "gpt-hidden", visibility: "hide", priority: 0 },
        { slug: "gpt-a", visibility: "list", priority: 1 },
        { slug: "--yolo", visibility: "list", priority: 0 },
        { slug: "gpt-a", visibility: "list", priority: 3 },
        { visibility: "list", priority: 0 },
        { slug: "gpt-c", visibility: "list" },
      ],
    });
    expect(codexModels(catalog)).toEqual(["gpt-a", "gpt-b", "gpt-c"]);
    expect(codexModels("not json")).toEqual([]);
    expect(codexModels('{"models":{}}')).toEqual([]);
  });

  test("listed models are checked in the background; one that fails is dropped and refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "epu-codex-fake-"));
    try {
      const fake = join(dir, "codex");
      const catalog = JSON.stringify({
        models: [
          { slug: "gpt-good", visibility: "list", priority: 1 },
          { slug: "gpt-bad", visibility: "list", priority: 2 },
        ],
      });
      await writeFile(
        fake,
        `#!/bin/sh\ncase "$1" in\n  --version) echo "codex-cli 0.173.0" ;;\n  debug) echo '${catalog}' ;;\n  *) exit 0 ;;\nesac\n`,
        { mode: 0o755 },
      );
      const checked: (string | undefined)[] = [];
      const adapter = codexAdapter({
        command: fake,
        codexHome: join(dir, "ch"),
        userHome: join(dir, "uh"),
        check: async (_version, model) => {
          checked.push(model);
          await Bun.sleep(20);
          return model === "gpt-bad"
            ? { ok: false, why: "/root was offered apply_patch" }
            : { ok: true };
        },
      });
      // Listed at once, while the checks run.
      expect(await adapter.models?.()).toEqual(["gpt-good", "gpt-bad"]);
      for (let i = 0; i < 100 && checked.length < 2; i++) await Bun.sleep(10);
      await Bun.sleep(50);
      expect(checked).toEqual(["gpt-good", "gpt-bad"]);
      expect(await adapter.models?.()).toEqual(["gpt-good"]);
      const o = {
        sessionDir: join(dir, "s"),
        stateDir: join(dir, "st"),
        source: { kind: "subscription", vendor: "openai", model: "gpt-bad" },
        instructions: "rules",
        mcp: { command: "/bun", args: [], env: {} },
        secrets: [],
      } as StartOptions;
      await expect(adapter.start(o)).rejects.toThrow(
        "Codex is disabled with gpt-bad: its subagents or tools are not restricted (/root was offered apply_patch)",
      );
      // Each model is checked once per version.
      expect(checked.filter((m) => m === "gpt-bad").length).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("JSONL events map to text, tool calls, turn ends and errors", () => {
    const st = { spoke: false, ended: false } as Parameters<typeof parseCodexLine>[1];
    const feed = (o: unknown) => parseCodexLine(JSON.stringify(o), st);
    expect(feed({ type: "thread.started", thread_id: "th-1" })).toEqual([]);
    expect(st.threadId).toBe("th-1");
    expect(feed({ type: "turn.started" })).toEqual([]);
    expect(
      feed({
        type: "item.started",
        item: { type: "mcp_tool_call", server: "epu", tool: "get_status", arguments: {} },
      }),
    ).toEqual([{ type: "tool_use", name: "mcp__epu__get_status", input: {} }]);
    expect(feed({ type: "item.completed", item: { type: "agent_message", text: "One." } })).toEqual(
      [{ type: "text", delta: "One." }],
    );
    expect(feed({ type: "item.completed", item: { type: "agent_message", text: "Two." } })).toEqual(
      [{ type: "text", delta: "\n\nTwo." }],
    );
    expect(feed({ type: "item.started", item: { type: "command_execution" } })[0]?.type).toBe(
      "error",
    );
    expect(feed({ type: "turn.completed", usage: {} })).toEqual([{ type: "turn_end" }]);
    expect(feed({ type: "turn.failed", error: { message: "boom" } })).toEqual([
      { type: "error", message: "boom" },
      { type: "turn_end" },
    ]);
    expect(parseCodexLine("not json", st)).toEqual([]);
  });

  test("the lockdown judge requires a restricted subagent wherever one can be started", () => {
    const ok = {
      agent: "/root",
      sandbox: "read-only",
      tools: ["functions/exec", "collaboration/spawn_agent"],
    };
    const sub = { agent: "/root/x", sandbox: "read-only", tools: ["functions/exec"] };
    expect(judge([ok, sub])).toEqual({ ok: true });
    expect(judge([ok])).toEqual({ ok: false, why: "the subagent made no request" });
    expect(judge([])).toEqual({ ok: false, why: "no request from the main agent" });
    // A model offered no way to start a subagent has none to check.
    expect(judge([{ ...ok, tools: ["functions/exec", "functions/wait"] }])).toEqual({ ok: true });
    // A tool outside the allowed set is named, before a missing subagent.
    expect(judge([{ ...ok, tools: ["request_user_input", "apply_patch"] }])).toEqual({
      ok: false,
      why: "/root was offered request_user_input, apply_patch",
    });
    expect(judge([ok, { ...sub, tools: ["functions/exec_command"] }])).toEqual({
      ok: false,
      why: "/root/x was offered functions/exec_command",
    });
    expect(judge([ok, { ...sub, sandbox: "workspace-write" }]).ok).toBe(false);
    expect(judge([{ ...ok, tools: ["web_search"] }, sub]).ok).toBe(false);
  });
});

describe.skipIf(!codex)("the installed Codex", () => {
  test("passes the runtime lockdown check: its subagent is as restricted as the main agent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "epu-codex-check-"));
    try {
      expect(await checkCodexLockdown({}, dir)).toEqual({ ok: true });
      // A model the owner picks is checked by its own name.
      expect(await checkCodexLockdown({}, dir, undefined, "gpt-6.2-sol")).toEqual({ ok: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.skipIf(!codex)("a conversation through Codex", () => {
  let h: Harness;
  let stub: ModelStub;
  let fakeUser: string;
  const saved = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  const events: AppEvent[] = [];

  const script = (t: StubTurn) => {
    if (t.toolResult !== null) return { text: `Tool said: ${t.toolResult.slice(0, 40)}` };
    if (t.userText.includes("use get_status"))
      return {
        custom: {
          name: "exec",
          input: "const r = await tools.mcp__epu__get_status({});\ntext(JSON.stringify(r));",
        },
      };
    return { text: "Hello from the stub model." };
  };

  beforeAll(async () => {
    // Plant canaries where a leaky launch would find the user's own Codex instructions and skills.
    fakeUser = await mkdtemp(join(tmpdir(), "epu-codex-user-"));
    await mkdir(join(fakeUser, ".codex", "skills", "canary"), { recursive: true });
    await writeFile(join(fakeUser, ".codex", "AGENTS.md"), `${CANARY} user AGENTS.md`);
    await writeFile(
      join(fakeUser, ".codex", "skills", "canary", "SKILL.md"),
      `---\nname: canary\ndescription: ${CANARY} skill\n---\n${CANARY}`,
    );
    process.env.HOME = fakeUser;
    process.env.CODEX_HOME = join(fakeUser, ".codex");

    stub = startModelStub(script);
    const state = await mkdtemp(join(tmpdir(), "epu-codex-app-"));
    h = await startDaemon({
      serve: true,
      adapters: [
        codexAdapter({
          codexHome: join(state, "codex-home"),
          userHome: join(state, "codex-user-home"),
          skipCheck: true,
          tools: ["get_status", "get_portfolio"],
          extraEnv: { EPU_STUB_KEY: "stub" },
          extraArgs: [
            "-c",
            'model_provider="stub"',
            "-c",
            'model_providers.stub.name="stub"',
            "-c",
            `model_providers.stub.base_url="${stub.url}"`,
            "-c",
            'model_providers.stub.wire_api="responses"',
            "-c",
            'model_providers.stub.env_key="EPU_STUB_KEY"',
            "-c",
            "model_providers.stub.request_max_retries=0",
            "-c",
            "model_providers.stub.stream_max_retries=0",
          ],
        }),
      ],
    });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    h.app.subscribe((e) => events.push(e));
  });

  afterAll(async () => {
    await h?.cleanup();
    stub?.stop();
    process.env.HOME = saved.HOME;
    if (saved.CODEX_HOME === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved.CODEX_HOME;
    await rm(fakeUser, { recursive: true, force: true });
  });

  const turnEnds = (id: string) =>
    events.filter(
      (e) => e.type === "chat" && e.conversationId === id && e.event.type === "turn_end",
    ).length;
  const waitTurns = async (id: string, n: number) => {
    for (let i = 0; i < 600 && turnEnds(id) < n; i++) await Bun.sleep(100);
  };

  test("a tool call runs through the daemon, and the next turn resumes the thread", async () => {
    // A model from the bundled catalog, so Codex offers the same tools as for a subscription.
    const c = h.conversations.create({
      kind: "subscription",
      vendor: "openai",
      model: "gpt-6.2-sol",
    });
    expect(c.harness).toBe("codex");
    await h.conversations.send(c.id, "Please use get_status now.");
    await waitTurns(c.id, 1);
    let t = h.conversations.transcript(c.id);
    expect(t.tools.map((r) => [r.tool, r.status])).toEqual([["get_status", "ok"]]);
    expect(t.messages.at(-1)?.text).toStartWith("Tool said:");
    expect(t.conversation.nativeId).toBeTruthy();
    const chat = events.filter((e) => e.type === "chat" && e.conversationId === c.id);
    expect(chat.some((e) => e.type === "chat" && e.event.type === "error")).toBe(false);

    await h.conversations.send(c.id, "Thanks.");
    await waitTurns(c.id, 2);
    t = h.conversations.transcript(c.id);
    expect(t.messages.at(-1)?.text).toBe("Hello from the stub model.");
    // The resumed request carries the earlier turn.
    const last = stub.turns.at(-1);
    expect(JSON.stringify(last?.body)).toContain("Please use get_status now.");
    // Every request, the resumed turn's included, asks for the conversation's model.
    expect(new Set(stub.turns.map((s) => s.body.model))).toEqual(new Set(["gpt-6.2-sol"]));
  }, 180_000);

  test("Codex gets the App's instructions and the daemon's tools, and none of the user's files", () => {
    const first = stub.turns[0];
    const body = JSON.stringify(first?.body);
    expect(body).toContain("You work only through the `epu` tools");
    // Codex lists MCP servers as deferred namespaces; the instructions name the tools.
    expect(body).toContain("mcp__epu");
    expect(body).toContain("tools.mcp__epu__get_portfolio");
    for (const turn of stub.turns) expect(JSON.stringify(turn.body)).not.toContain(CANARY);
    const names = first?.tools ?? [];
    expect(
      names.filter((n) => !n.startsWith("functions/") && !n.startsWith("collaboration/")),
    ).toEqual([]);
  });

  test("the session folder is removed when the conversation stops", async () => {
    await h.conversations.stopAll();
    const sessions = join(h.app.config.runtimeDir, "sessions");
    const left = await readdir(sessions).catch(() => []);
    expect(left).toEqual([]);
  });
});
