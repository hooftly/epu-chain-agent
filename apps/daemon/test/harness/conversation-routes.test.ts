import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EventQueue } from "../../src/harness/launch.ts";
import type { HarnessAdapter, StartOptions } from "../../src/harness/types.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";

/** A Harness that answers every message with an echo, split into two deltas. */
function echoAdapter(starts: StartOptions[]): HarnessAdapter {
  return {
    id: "claude-code",
    supports: (s) => s.kind === "subscription" && s.vendor === "anthropic",
    status: async () => ({ installed: true, version: "9.9.9", meetsMinimum: true, signedIn: true }),
    models: async () => ["fable", "opus"],
    async start(o) {
      starts.push(o);
      const events = new EventQueue();
      let interrupted = false;
      return {
        events,
        nativeId: () => "native-1",
        async send(text) {
          setTimeout(() => {
            if (interrupted) return;
            events.push({ type: "text", delta: "echo: " });
            events.push({ type: "tool_use", name: "mcp__epu__get_status", input: {} });
            events.push({ type: "text", delta: text });
            events.push({ type: "turn_end" });
          }, 30);
        },
        async interrupt() {
          interrupted = true;
          events.push({ type: "turn_end" });
        },
        async close() {
          events.close();
        },
      };
    },
  };
}

describe("conversation routes and the event stream", () => {
  let h: Harness;
  let owner: string;
  const starts: StartOptions[] = [];

  beforeAll(async () => {
    h = await startDaemon({ adapters: [echoAdapter(starts)] });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    owner = h.app.tokens.issue("owner");
  });
  afterAll(async () => {
    await h.cleanup();
  });

  test("create, send, stream and read back a conversation", async () => {
    const stream = await h.call("GET", "/api/owner/events", { token: owner });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();

    const created = await h.call("POST", "/api/owner/conversations", {
      token: owner,
      body: { source: { kind: "subscription", vendor: "anthropic" } },
    });
    expect(created.status).toBe(201);
    const c = (await created.json()) as { id: string; harness: string };
    expect(c.harness).toBe("claude-code");

    const sent = await h.call("POST", `/api/owner/conversations/${c.id}/messages`, {
      token: owner,
      body: { text: "What is my balance?" },
    });
    expect(sent.status).toBe(202);

    let text = "";
    const decoder = new TextDecoder();
    while (!text.includes('"turn_end"')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    await reader.cancel();
    const events = text
      .split("\n\n")
      .filter((b) => b.startsWith("data: "))
      .map((b) => JSON.parse(b.slice(6)));
    const chat = events.filter((e) => e.type === "chat").map((e) => e.event);
    expect(chat).toEqual([
      { type: "text", delta: "echo: " },
      { type: "tool_use", name: "get_status", input: {} },
      { type: "text", delta: "What is my balance?" },
      { type: "turn_end" },
    ]);

    const t = (await (
      await h.call("GET", `/api/owner/conversations/${c.id}`, { token: owner })
    ).json()) as {
      conversation: { title: string; nativeId: string };
      messages: { role: string; text: string }[];
    };
    expect(t.conversation.title).toBe("What is my balance?");
    expect(t.conversation.nativeId).toBe("native-1");
    // Assistant text is split at the tool call so tool records interleave by time.
    expect(t.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "What is my balance?"],
      ["assistant", "echo: "],
      ["assistant", "What is my balance?"],
    ]);

    const list = (await (
      await h.call("GET", "/api/owner/conversations", { token: owner })
    ).json()) as unknown[];
    expect(list.length).toBe(1);
  });

  test("the Harness gets the shim, a session token, and no relay for a subscription", () => {
    const o = starts[0] as StartOptions;
    expect(o.relay).toBeUndefined();
    expect(o.mcp.env.EPU_MCP_URL).toEndWith("/mcp");
    expect(h.app.tokens.kindOf(o.mcp.env.EPU_SESSION_TOKEN)).toBe("session");
    expect(o.instructions).toContain("epu");
  });

  test("a message while the agent is answering is refused; interrupt ends the turn", async () => {
    const c = h.conversations.create({ kind: "subscription", vendor: "anthropic" });
    await h.conversations.send(c.id, "first");
    await expect(h.conversations.send(c.id, "second")).rejects.toThrow("still answering");
    const res = await h.call("POST", `/api/owner/conversations/${c.id}/interrupt`, {
      token: owner,
    });
    expect(res.status).toBe(202);
    await Bun.sleep(50);
    expect(h.conversations.transcript(c.id).busy).toBe(false);
  });

  test("endpoints are validated, and connections report each reason", async () => {
    const bad = await h.call("PUT", "/api/owner/endpoints/Bad_Id", {
      token: owner,
      body: { label: "x", baseUrl: "ftp://nope" },
    });
    expect(bad.status).toBe(400);
    const ok = await h.call("PUT", "/api/owner/endpoints/local", {
      token: owner,
      body: { label: "Local", baseUrl: "http://127.0.0.1:9/v1" },
    });
    expect(ok.status).toBe(200);
    const conns = (await (
      await h.call("GET", "/api/owner/connections", { token: owner })
    ).json()) as {
      id: string;
      available: boolean;
      reason?: string;
      models?: string[];
    }[];
    expect(conns.find((x) => x.id === "claude-subscription")?.available).toBe(true);
    expect(conns.find((x) => x.id === "claude-subscription")?.models).toEqual(["fable", "opus"]);
    expect(conns.find((x) => x.id === "anthropic-api")?.reason).toBe("keyMissing");
    // OMP is not registered in this daemon, so the endpoint has no connection.
    expect(conns.some((x) => x.id === "openai:local")).toBe(false);
  });

  test("a subscription conversation keeps its chosen model; a name that is not one is refused", async () => {
    const created = await h.call("POST", "/api/owner/conversations", {
      token: owner,
      body: { source: { kind: "subscription", vendor: "anthropic", model: "opus" } },
    });
    expect(created.status).toBe(201);
    const c = (await created.json()) as { id: string; source: { model?: string } };
    expect(c.source.model).toBe("opus");
    const before = starts.length;
    await h.conversations.send(c.id, "hi");
    expect(starts.slice(before).map((s) => s.source)).toEqual([
      { kind: "subscription", vendor: "anthropic", model: "opus" },
    ]);
    for (const model of ["--dangerously-skip-permissions", "a b", ""]) {
      const bad = await h.call("POST", "/api/owner/conversations", {
        token: owner,
        body: { source: { kind: "subscription", vendor: "anthropic", model } },
      });
      expect(bad.status).toBe(400);
    }
  });

  test("a source without a Harness in this build is refused", async () => {
    const res = await h.call("POST", "/api/owner/conversations", {
      token: owner,
      body: { source: { kind: "subscription", vendor: "openai" } },
    });
    expect(res.status).toBe(400);
  });

  test("conversations need the app signed in", async () => {
    const c = h.conversations.create({ kind: "subscription", vendor: "anthropic" });
    await h.conversations.stopAll();
    h.app.wallet.seal();
    await expect(h.conversations.send(c.id, "hi")).rejects.toThrow("sign in");
    await h.app.wallet.login(PASSWORD);
  });
});
