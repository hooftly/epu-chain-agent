import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AppEvent } from "../../src/app.ts";
import { ompAdapter } from "../../src/harness/omp.ts";
import { TOOLS } from "../../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";

// Req 6.6: a real conversation with Inkling 2 Mini served locally over an OpenAI-compatible
// endpoint, through OMP and the relay. Local only: set EPU_INKLING_URL to the endpoint's /v1 base.
const endpoint = process.env.EPU_INKLING_URL;
const omp = Bun.which("omp");

describe.skipIf(!endpoint || !omp)("OMP with a local Inkling 2 Mini", () => {
  let h: Harness;
  const events: AppEvent[] = [];

  beforeAll(async () => {
    h = await startDaemon({
      serve: true,
      adapters: [ompAdapter({ tools: TOOLS.map((t) => t.name) })],
    });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    h.app.subscribe((e) => events.push(e));
    h.conversations.saveEndpoint({
      sourceId: "inkling",
      label: "Inkling",
      baseUrl: endpoint as string,
    });
  });

  afterAll(async () => {
    await h?.cleanup();
  });

  test("the model calls a tool and answers from its result", async () => {
    const conn = (await h.conversations.connections()).find((c) => c.id === "openai:inkling");
    expect(conn?.available).toBe(true);
    const c = h.conversations.create(conn?.source ?? ({} as never));
    await h.conversations.send(
      c.id,
      "Which chain profiles are configured? Use your tools to check.",
    );
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      if (
        events.some(
          (e) => e.type === "chat" && e.conversationId === c.id && e.event.type === "turn_end",
        )
      )
        break;
      await Bun.sleep(250);
    }
    const t = h.conversations.transcript(c.id);
    const errors = events.filter((e) => e.type === "chat" && e.event.type === "error");
    expect(errors).toEqual([]);
    expect(t.tools.map((r) => r.tool)).toContain("list_chains");
    expect(t.tools.every((r) => r.status === "ok")).toBe(true);
    const reply = t.messages
      .filter((m) => m.role === "assistant")
      .map((m) => m.text)
      .join(" ");
    expect(reply.length).toBeGreaterThan(0);
    console.log(`tools: ${t.tools.map((r) => r.tool).join(", ")}\nreply: ${reply.slice(0, 400)}`);
  }, 300_000);
});
