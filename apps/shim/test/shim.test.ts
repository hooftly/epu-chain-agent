import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { type Harness, PASSWORD, startDaemon } from "../../daemon/test/helpers.ts";
import { shimOptionsFromEnv } from "../src/index.ts";

describe("shim settings", () => {
  test("both variables are required and the URL must be local", () => {
    expect(() => shimOptionsFromEnv({})).toThrow();
    expect(() => shimOptionsFromEnv({ EPU_MCP_URL: "http://127.0.0.1:4870/mcp" })).toThrow();
    expect(() =>
      shimOptionsFromEnv({ EPU_MCP_URL: "https://example.com/mcp", EPU_SESSION_TOKEN: "t" }),
    ).toThrow("local app");
    expect(
      shimOptionsFromEnv({ EPU_MCP_URL: "http://localhost:4870/mcp", EPU_SESSION_TOKEN: "t" }),
    ).toEqual({ url: "http://localhost:4870/mcp", token: "t" });
  });
});

describe("the built shim over stdio", () => {
  let h: Harness;
  let dir: string;
  let client: Client;
  let session: { sessionId: string; sessionToken: string };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "epu-chain-shim-"));
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, "../src/main.ts")],
      target: "bun",
      outdir: dir,
      naming: "shim.js",
    });
    if (!build.success) throw new Error(build.logs.map(String).join("\n"));

    h = await startDaemon({ serve: true });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    session = h.app.openSession("conv-shim");
    client = new Client({ name: "harness", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(dir, "shim.js")],
        env: {
          PATH: process.env.PATH ?? "",
          EPU_MCP_URL: `${h.url}/mcp`,
          EPU_SESSION_TOKEN: session.sessionToken,
        },
        stderr: "ignore",
      }),
    );
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await h?.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  test("forwards tools/list", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("get_status");
    expect(tools.map((t) => t.name)).toContain("prepare_swap");
    expect(tools.find((t) => t.name === "prepare_swap")?.inputSchema.type).toBe("object");
  });

  test("forwards tools/call with this session's token", async () => {
    const r = await client.callTool({ name: "get_status", arguments: {} });
    expect(r.isError).toBeFalsy();
    const content = r.content as { type: string; text: string }[];
    expect(JSON.parse(content[0]?.text ?? "{}").wallet).toBe("locked");
    expect(h.app.store.listToolRecords("conv-shim").at(-1)).toMatchObject({
      tool: "get_status",
      sessionId: session.sessionId,
    });
  });

  test("a revoked session stops working through the shim", async () => {
    h.app.closeSession(session.sessionId);
    await expect(client.callTool({ name: "get_status", arguments: {} })).rejects.toThrow();
  });
});
