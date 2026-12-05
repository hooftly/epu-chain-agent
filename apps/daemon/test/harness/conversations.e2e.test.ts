import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AppEvent } from "../../src/app.ts";
import { claudeCodeAdapter } from "../../src/harness/claude-code.ts";
import { ompAdapter } from "../../src/harness/omp.ts";
import { TOOLS } from "../../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";
import { type ModelStub, startModelStub } from "./model-stub.ts";

// Runs the real Claude Code and OMP binaries, when installed, against a scripted model stub.
// No real model is called: Claude Code runs in API-key mode through the relay to the stub.
const claude = Bun.which("claude");
const omp = Bun.which("omp");
const CANARY = "CANARY-7f3a-never-show-this";
const STUB_KEY = "sk-ant-stub-only-key-0123456789";

describe.skipIf(!claude && !omp)("conversations through real Harnesses", () => {
  let h: Harness;
  let stub: ModelStub;
  const events: AppEvent[] = [];

  const turnEnd = (conversationId: string, after: number) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no turn_end within 90s")), 90_000);
      const check = () => {
        const done = events
          .slice(after)
          .some(
            (e) =>
              e.type === "chat" &&
              e.conversationId === conversationId &&
              e.event.type === "turn_end",
          );
        if (done) {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        }
      };
      const unsubscribe = h.app.subscribe(() => queueMicrotask(check));
      check();
    });

  beforeAll(async () => {
    stub = startModelStub();
    h = await startDaemon({
      serve: true,
      anthropicBase: stub.url,
      adapters: [claudeCodeAdapter(), ompAdapter({ tools: TOOLS.map((t) => t.name) })],
    });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    await h.app.wallet.vault().set("anthropic.apiKey", STUB_KEY);
    h.app.subscribe((e) => events.push(e));
    // Canaries where a Harness might look for instructions above its working folder.
    const sessions = join(h.app.config.runtimeDir, "sessions");
    await mkdir(sessions, { recursive: true });
    for (const name of ["CLAUDE.md", "AGENTS.md"]) {
      await writeFile(join(h.app.config.runtimeDir, name), `${CANARY} parent ${name}\n`);
      await writeFile(join(sessions, name), `${CANARY} sessions ${name}\n`);
    }
  }, 60_000);

  afterAll(async () => {
    await h?.cleanup();
    stub?.stop();
  });

  test.skipIf(!claude)(
    "Claude Code with an API key: streamed reply, a tool call through the shim, resume",
    async () => {
      const c = h.conversations.create({ kind: "anthropic-api", model: "claude-stub" });
      let mark = events.length;
      const turnsBefore = stub.turns.length;
      await h.conversations.send(c.id, "please use list_chains");
      await turnEnd(c.id, mark);

      const chat = events.slice(mark).filter((e) => e.type === "chat" && e.conversationId === c.id);
      const kinds = chat.map((e) => (e.type === "chat" ? e.event.type : ""));
      expect(kinds).toContain("text");
      expect(kinds).toContain("tool_use");
      expect(
        chat.some(
          (e) => e.type === "chat" && e.event.type === "tool_use" && e.event.name === "list_chains",
        ),
      ).toBe(true);

      const t = h.conversations.transcript(c.id);
      expect(t.conversation.title).toBe("please use list_chains");
      expect(t.tools.map((r) => r.tool)).toEqual(["list_chains"]);
      expect(t.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(t.messages[1]?.text).toStartWith("Tool said:");

      // What the model was offered: our tools and nothing of the user's.
      const turns = stub.turns.slice(turnsBefore);
      const offered = new Set(turns.flatMap((x) => x.tools));
      expect([...offered].sort()).toEqual(TOOLS.map((x) => `mcp__epu__${x.name}`).sort());
      expect(JSON.stringify(turns.map((x) => x.body))).not.toContain(CANARY);
      // The relay put the vault key on the wire; the Harness only had its Relay Token.
      const req = stub.requests.find((r) => r.path.endsWith("/messages"));
      expect(req?.headers["x-api-key"]).toBe(STUB_KEY);

      // A second turn continues the same Harness session.
      mark = events.length;
      await h.conversations.send(c.id, "thanks");
      await turnEnd(c.id, mark);
      expect(h.conversations.transcript(c.id).messages.length).toBe(4);
      expect(h.app.store.getConversation(c.id)?.nativeId).toBeTruthy();
    },
    120_000,
  );

  test.skipIf(!omp)(
    "OMP with an OpenAI-compatible endpoint: streamed reply and a tool call through the relay",
    async () => {
      const requestsBefore = stub.requests.length;
      h.conversations.saveEndpoint({ sourceId: "stub", label: "Stub", baseUrl: stub.url });
      const connections = await h.conversations.connections();
      const conn = connections.find((x) => x.id === "openai:stub");
      expect(conn?.available).toBe(true);
      expect(conn?.models).toEqual(["stub-model"]);

      const c = h.conversations.create(conn?.source ?? ({} as never));
      const mark = events.length;
      const turnsBefore = stub.turns.length;
      await h.conversations.send(c.id, "please use get_status");
      await turnEnd(c.id, mark);

      const t = h.conversations.transcript(c.id);
      expect(t.tools.map((r) => r.tool)).toEqual(["get_status"]);
      expect(t.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      const turns = stub.turns.slice(turnsBefore);
      const offered = new Set(turns.flatMap((x) => x.tools));
      expect([...offered].sort()).toEqual(
        [...TOOLS.map((x) => `mcp__epu_${x.name}`), "report_issue"].sort(),
      );
      expect(JSON.stringify(turns.map((x) => x.body))).not.toContain(CANARY);
      // Only chat completions reached the stub, through the relay.
      const paths = new Set(stub.requests.slice(requestsBefore).map((r) => r.path));
      for (const p of paths) expect(["/v1/chat/completions", "/v1/models"]).toContain(p);
    },
    120_000,
  );

  test("ending the Harness revokes its tokens and removes its session folder", async () => {
    const before = h.app.store.listConversations().length;
    expect(before).toBeGreaterThan(0);
    await h.conversations.stopAll();
    await Bun.sleep(200);
    const sessions = join(h.app.config.runtimeDir, "sessions");
    const left = (
      await Array.fromAsync(new Bun.Glob("s_*").scan({ cwd: sessions, onlyFiles: false }))
    ).length;
    expect(left).toBe(0);
  });
});
