import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LocalModels } from "@epu-chain/shared";
import type { HarnessAdapter } from "../../src/harness/types.ts";
import { freePort, type Harness, PASSWORD, startDaemon } from "../helpers.ts";

/** An OMP that reports itself installed at a version, and is never started here. */
function ompAt(version: string, meetsMinimum: boolean): HarnessAdapter {
  return {
    id: "omp",
    supports: (s) => s.kind === "openai-compatible",
    status: async () => ({ installed: true, version, meetsMinimum, signedIn: "unknown" }),
    start: () => Promise.reject(new Error("not started in this test")),
  };
}

describe("model servers on this computer (Req 6.9)", () => {
  let h: Harness;
  let owner: string;
  let models: ReturnType<typeof Bun.serve>;
  let empty: ReturnType<typeof Bun.serve>;
  const seen: string[] = [];
  const dead = freePort();

  beforeAll(async () => {
    models = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        seen.push(new URL(req.url).pathname);
        return Response.json({
          object: "list",
          data: [{ id: "small-model" }, { id: "big-model" }],
        });
      },
    });
    // Answers, but lists no models, like a server with nothing loaded.
    empty = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ data: [] }) });
    h = await startDaemon({
      adapters: [ompAt("19.4.1", true)],
      localServers: [
        { name: "Stub", port: models.port as number },
        { name: "Empty", port: empty.port as number },
        { name: "Nothing", port: dead },
      ],
    });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    owner = h.app.tokens.issue("owner");
  });
  afterAll(async () => {
    await h.cleanup();
    models.stop(true);
    empty.stop(true);
  });

  const look = async () => {
    const res = await h.call("GET", "/api/owner/local-models", { token: owner });
    expect(res.status).toBe(200);
    return (await res.json()) as LocalModels;
  };

  test("only servers that list models are offered, and every port looked at is reported", async () => {
    const found = await look();
    expect(found.omp).toEqual({ installed: true, version: "19.4.1", meetsMinimum: true });
    expect(found.servers).toEqual([
      {
        name: "Stub",
        baseUrl: `http://127.0.0.1:${models.port}/v1`,
        models: ["small-model", "big-model"],
        sourceId: null,
      },
    ]);
    expect(found.looked.map((x) => x.name)).toEqual(["Stub", "Empty", "Nothing"]);
    expect(seen).toContain("/v1/models");
  });

  test("a saved endpoint at the same address is matched, however it is spelled", async () => {
    const saved = await h.call("PUT", "/api/owner/endpoints/stub", {
      token: owner,
      body: { label: "Stub", baseUrl: `http://LOCALHOST:${models.port}/v1/` },
    });
    expect(saved.status).toBe(200);
    expect((await look()).servers[0]?.sourceId).toBe("stub");
    const conns = await h.conversations.connections();
    const c = conns.find((x) => x.id === "openai:stub");
    expect(c?.available).toBe(true);
    expect(c?.models).toEqual(["small-model", "big-model"]);
  });

  test("the list needs the owner", async () => {
    expect((await h.call("GET", "/api/owner/local-models")).status).toBe(401);
  });
});

describe("model servers without OMP in the build", () => {
  test("reports no OMP and still looks", async () => {
    const h = await startDaemon({ localServers: [{ name: "Nothing", port: freePort() }] });
    try {
      const found = await h.conversations.localModels();
      expect(found).toEqual({
        omp: null,
        servers: [],
        looked: [{ name: "Nothing", port: found.looked[0]?.port ?? 0 }],
      });
    } finally {
      await h.cleanup();
    }
  });
});
