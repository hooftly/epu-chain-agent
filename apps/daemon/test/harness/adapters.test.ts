import { describe, expect, test } from "bun:test";
import { claudeCodeLaunch, parseClaudeLine } from "../../src/harness/claude-code.ts";
import { plainToolName, titleFrom } from "../../src/harness/conversations.ts";
import {
  assertNoSecrets,
  baseEnv,
  ENV_ALLOWLIST,
  EventQueue,
  versionAtLeast,
} from "../../src/harness/launch.ts";
import { ompLaunch, parseOmpLine } from "../../src/harness/omp.ts";
import type { HarnessEvent, StartOptions } from "../../src/harness/types.ts";

const base: StartOptions = {
  sessionDir: "/run/app/sessions/s_1",
  stateDir: "/data/app/harness/c_1",
  source: { kind: "subscription", vendor: "anthropic" },
  instructions: "Use the tools.",
  mcp: {
    command: "/usr/bin/bun",
    args: ["/run/app/shim/shim.js"],
    env: { EPU_MCP_URL: "http://127.0.0.1:4870/mcp", EPU_SESSION_TOKEN: "session-token" },
  },
  secrets: [],
};

const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

describe("launch environment", () => {
  test("only allowlisted variables are inherited", () => {
    const env = baseEnv({ PATH: "/bin", HOME: "/home/u", SECRET_TOKEN: "x", LANG: "C" });
    expect(env).toEqual({ PATH: "/bin", LANG: "C" });
    expect([...ENV_ALLOWLIST]).toEqual([
      "PATH",
      "LANG",
      "TERM",
      "TMPDIR",
      "USER",
      "XDG_RUNTIME_DIR",
    ]);
  });

  test("a vault value anywhere in a launch refuses it", () => {
    const spec = claudeCodeLaunch(base, { userHome: "/home/u" });
    const secret = "sk-very-secret-value-123";
    expect(() => assertNoSecrets(spec, [secret])).not.toThrow();
    for (const leak of [
      { ...spec, args: [...spec.args, secret] },
      { ...spec, env: { ...spec.env, X: `a${secret}` } },
      { ...spec, files: { "/f": `{"k":"${secret}"}` } },
    ]) {
      expect(() => assertNoSecrets(leak, [secret])).toThrow("secret");
    }
  });

  test("versions compare numerically", () => {
    expect(versionAtLeast("2.1.336", "2.1.336")).toBe(true);
    expect(versionAtLeast("2.1.400", "2.1.336")).toBe(true);
    expect(versionAtLeast("2.10.0", "2.9.9")).toBe(true);
    expect(versionAtLeast("2.1.99", "2.1.336")).toBe(false);
    expect(versionAtLeast("19.4.1", "19.4.1")).toBe(true);
  });
});

describe("Claude Code launch", () => {
  test("subscription mode: verified flags, the user's HOME, no relay", () => {
    const spec = claudeCodeLaunch({ ...base, resumeId: "sess-1" }, { userHome: "/home/u" });
    const a = spec.args;
    for (const f of [
      "-p",
      "--verbose",
      "--include-partial-messages",
      "--strict-mcp-config",
      "--disable-slash-commands",
    ]) {
      expect(a).toContain(f);
    }
    expect(flag(a, "--input-format")).toBe("stream-json");
    expect(flag(a, "--output-format")).toBe("stream-json");
    expect(flag(a, "--tools")).toBe("");
    expect(flag(a, "--allowedTools")).toBe("mcp__epu__*");
    expect(flag(a, "--permission-mode")).toBe("dontAsk");
    expect(flag(a, "--setting-sources")).toBe("project");
    expect(flag(a, "--system-prompt")).toBe("Use the tools.");
    expect(flag(a, "--resume")).toBe("sess-1");
    expect(a).not.toContain("--bare");
    expect(spec.env.HOME).toBe("/home/u");
    expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
    for (const k of [
      "CLAUDE_CODE_DISABLE_CLAUDE_MDS",
      "CLAUDE_CODE_DISABLE_AUTO_MEMORY",
      "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS",
      "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    ]) {
      expect(spec.env[k]).toBe("1");
    }
    const mcp = JSON.parse(spec.files[flag(a, "--mcp-config") as string] as string);
    expect(mcp).toEqual({
      mcpServers: {
        epu: { command: "/usr/bin/bun", args: ["/run/app/shim/shim.js"], env: base.mcp.env },
      },
    });
    expect(spec.cwd).toBe(base.sessionDir);
  });

  test("API mode: --bare, the chosen model, the relay and an App-owned HOME", () => {
    const spec = claudeCodeLaunch({
      ...base,
      source: { kind: "anthropic-api", model: "claude-x" },
      relay: { baseUrl: "http://127.0.0.1:4870/relay/anthropic", token: "relay-token" },
    });
    expect(spec.args).toContain("--bare");
    expect(flag(spec.args, "--model")).toBe("claude-x");
    expect(spec.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:4870/relay/anthropic");
    expect(spec.env.ANTHROPIC_API_KEY).toBe("relay-token");
    expect(spec.env.HOME).toBe("/data/app/harness/c_1/home");
    expect(spec.dirs).toEqual(["/data/app/harness/c_1/home"]);
  });

  test("subscription mode: the chosen model, or none for the CLI's default", () => {
    expect(claudeCodeLaunch(base, { userHome: "/home/u" }).args).not.toContain("--model");
    const spec = claudeCodeLaunch(
      { ...base, source: { kind: "subscription", vendor: "anthropic", model: "opus" } },
      { userHome: "/home/u" },
    );
    expect(flag(spec.args, "--model")).toBe("opus");
    expect(spec.args).not.toContain("--bare");
    expect(spec.env.HOME).toBe("/home/u");
  });

  test("API mode without the relay is refused", () => {
    expect(() =>
      claudeCodeLaunch({ ...base, source: { kind: "anthropic-api", model: "m" } }),
    ).toThrow();
  });
});

describe("Claude Code stream-json", () => {
  const transcript = [
    { type: "system", subtype: "init", session_id: "sess-42", tools: ["mcp__epu__get_status"] },
    { type: "stream_event", event: { type: "message_start" }, session_id: "sess-42" },
    {
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Check" },
      },
    },
    {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ing." } },
    },
    {
      type: "stream_event",
      event: {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: "{}" },
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "t1", name: "mcp__epu__get_status", input: {} },
        ],
      },
      parent_tool_use_id: null,
    },
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "{}" }] },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "t2", name: "mcp__epu__list_chains", input: {} }],
      },
      parent_tool_use_id: "t9",
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Checking.",
      session_id: "sess-42",
    },
    {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "API Error: 529 overloaded",
    },
  ].map((x) => JSON.stringify(x));

  test("maps to text, main-thread tool calls, turn ends and errors", () => {
    let session = "";
    const events = transcript.flatMap((l) =>
      parseClaudeLine(l, (id) => {
        session = id;
      }),
    );
    expect(session).toBe("sess-42");
    expect(events).toEqual([
      { type: "text", delta: "Check" },
      { type: "text", delta: "ing." },
      { type: "tool_use", name: "mcp__epu__get_status", input: {} },
      { type: "turn_end" },
      { type: "error", message: "API Error: 529 overloaded" },
      { type: "turn_end" },
    ]);
  });

  test("ignores lines that are not JSON", () => {
    expect(parseClaudeLine("not json", () => undefined)).toEqual([]);
  });
});

describe("OMP launch", () => {
  const source = {
    kind: "openai-compatible" as const,
    sourceId: "local",
    baseUrl: "http://192.0.2.1:8000/v1",
    model: "inkling-2-mini",
    hasKey: false,
  };

  test("App-owned agent folder and HOME, verified flags, relay-only provider", () => {
    const spec = ompLaunch(
      {
        ...base,
        source,
        relay: { baseUrl: "http://127.0.0.1:4870/relay/openai/v1", token: "relay-token" },
        resumeId: "omp-1",
      },
      { tools: ["get_status", "prepare_swap"] },
    );
    const a = spec.args;
    for (const f of [
      "--no-ui",
      "--no-title",
      "--offline",
      "--no-skills",
      "--no-extensions",
      "--no-rules",
      "--no-context-files",
      "--no-lsp",
    ]) {
      expect(a).toContain(f);
    }
    expect(flag(a, "--mode")).toBe("rpc");
    expect(flag(a, "--model")).toBe("epu-relay/inkling-2-mini");
    expect(flag(a, "--tools")).toBe("mcp__epu_get_status,mcp__epu_prepare_swap");
    expect(flag(a, "--cwd")).toBe(base.sessionDir);
    expect(flag(a, "--resume")).toBe("omp-1");
    expect(spec.env.HOME).toBe("/data/app/harness/c_1/home");
    expect(spec.env.PI_CODING_AGENT_DIR).toBe("/data/app/harness/c_1/agent");
    const models = JSON.parse(spec.files["/data/app/harness/c_1/agent/models.yml"] as string);
    expect(models.providers["epu-relay"]).toMatchObject({
      baseUrl: "http://127.0.0.1:4870/relay/openai/v1",
      api: "openai-completions",
      apiKey: "relay-token",
    });
    // The real endpoint is never given to OMP; only the relay is.
    expect(JSON.stringify(spec)).not.toContain("192.0.2.1");
  });
});

describe("OMP RPC events", () => {
  const transcript = [
    { type: "ready", protocolVersion: 1 },
    { type: "response", command: "get_state", success: true, data: { sessionId: "omp-7" } },
    { type: "response", command: "prompt", success: true },
    { type: "agent_start" },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "{}" } },
    { type: "tool_execution_start", toolCallId: "c1", toolName: "mcp__epu_get_status", args: {} },
    { type: "tool_execution_end", toolCallId: "c1", toolName: "mcp__epu_get_status" },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "All " } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "good." } },
    { type: "message_end", message: { role: "assistant", stopReason: "stop" } },
    { type: "agent_end" },
    {
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "401 bad key" },
    },
    { type: "response", command: "prompt", success: false, error: "busy" },
  ].map((x) => JSON.stringify(x));

  test("maps to ready, session, text, tool calls, turn ends and errors", () => {
    const results = transcript.map(parseOmpLine);
    expect(results[0]?.ready).toBe(true);
    expect(results[1]?.sessionId).toBe("omp-7");
    const events: HarnessEvent[] = results.flatMap((r) => r.events);
    expect(events).toEqual([
      { type: "tool_use", name: "mcp__epu_get_status", input: {} },
      { type: "text", delta: "All " },
      { type: "text", delta: "good." },
      { type: "turn_end" },
      { type: "error", message: "401 bad key" },
      { type: "error", message: "busy" },
      { type: "turn_end" },
    ]);
  });
});

describe("conversation helpers", () => {
  test("titles come from the first line of the first message", () => {
    expect(titleFrom("  What is my balance?\nmore")).toBe("What is my balance?");
    expect(titleFrom("x".repeat(100))).toHaveLength(60);
    expect(titleFrom("   ")).toBe("New conversation");
  });

  test("Harness tool names map to the Daemon's", () => {
    expect(plainToolName("mcp__epu__get_status")).toBe("get_status");
    expect(plainToolName("mcp__epu_get_status")).toBe("get_status");
    expect(plainToolName("get_status")).toBe("get_status");
  });

  test("the event queue delivers in order and ends on close", async () => {
    const q = new EventQueue();
    q.push({ type: "text", delta: "a" });
    const got: HarnessEvent[] = [];
    const done = (async () => {
      for await (const e of q) got.push(e);
    })();
    q.push({ type: "turn_end" });
    q.close();
    await done;
    expect(got).toEqual([{ type: "text", delta: "a" }, { type: "turn_end" }]);
  });
});
