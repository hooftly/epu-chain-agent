import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { AppEvent } from "../src/app.ts";
import { callTool, defineTool, SEALED_MESSAGE, TOOL_TIERS } from "../src/mcp/registry.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

const EXPECTED = [
  "get_status",
  "list_chains",
  "get_portfolio",
  "find_token",
  "find_pools",
  "get_quote",
  "get_price_history",
  "show_chart",
  "get_pending_action",
  "list_activity",
  "prepare_swap",
  "get_balance",
  "read_contract",
  "get_transaction",
  "resolve_name",
  "get_allowances",
  "prepare_send",
  "prepare_contract_call",
  "prepare_revoke",
  "prepare_wrap",
  "get_positions",
  "check_pool",
  "prepare_open_position",
  "prepare_add_liquidity",
  "prepare_remove_liquidity",
  "prepare_collect_fees",
  "prepare_rebalance_position",
  "pause_autopilot",
];

describe("Property 3: no tool can approve or sign", () => {
  test("every tool is read, prepare or tighten", () => {
    expect([...TOOL_TIERS].sort()).toEqual(["prepare", "read", "tighten"]);
    for (const t of TOOLS) expect(TOOL_TIERS).toContain(t.tier);
    expect(TOOLS.filter((t) => t.tier === "prepare").map((t) => t.name)).toEqual([
      "prepare_swap",
      "prepare_send",
      "prepare_contract_call",
      "prepare_revoke",
      "prepare_wrap",
      "prepare_open_position",
      "prepare_add_liquidity",
      "prepare_remove_liquidity",
      "prepare_collect_fees",
      "prepare_rebalance_position",
    ]);
    expect(TOOLS.filter((t) => t.tier === "tighten").map((t) => t.name)).toEqual([
      "pause_autopilot",
    ]);
  });

  test("the tool set is exactly the documented one", () => {
    expect(TOOLS.map((t) => t.name)).toEqual(EXPECTED);
    for (const t of TOOLS) {
      expect(t.name).not.toMatch(/approve|sign|unlock|resume|secret|password|policy|key/);
    }
  });
});

describe("MCP at /mcp", () => {
  let h: Harness;
  let session: { sessionId: string; sessionToken: string };
  let client: Client;
  const events: AppEvent[] = [];

  const connect = async (token: string) => {
    const c = new Client({ name: "test", version: "1.0.0" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
        fetch: h.fetch,
      }),
    );
    return c;
  };
  const text = (r: { content?: unknown }) =>
    ((r.content as { type: string; text: string }[])[0] as { text: string }).text;

  beforeAll(async () => {
    h = await startDaemon();
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    h.app.subscribe((e) => events.push(e));
    session = h.app.openSession("conv-1");
    client = await connect(session.sessionToken);
  });
  afterAll(async () => {
    await client?.close();
    await h.cleanup();
  });

  test("lists exactly the registered tools, each with an object input schema", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED].sort());
    for (const t of tools) expect(t.inputSchema.type).toBe("object");
    expect(tools.find((t) => t.name === "get_status")?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === "prepare_swap")?.annotations?.readOnlyHint).toBe(false);
  });

  test("a call returns JSON text and leaves a Tool record for the session's conversation", async () => {
    const before = events.length;
    const r = await client.callTool({ name: "get_status", arguments: {} });
    expect(r.isError).toBeFalsy();
    const status = JSON.parse(text(r));
    expect(status.wallet).toBe("locked");
    expect(status.limits.perTxCapUsd).toBe(100);
    const records = h.app.store.listToolRecords("conv-1");
    const last = records.at(-1);
    expect(last).toMatchObject({
      tool: "get_status",
      status: "ok",
      sessionId: session.sessionId,
      conversationId: "conv-1",
    });
    expect(events.slice(before).some((e) => e.type === "tool")).toBe(true);
  });

  test("list_chains needs no RPC and marks fork profiles", async () => {
    const r = await client.callTool({ name: "list_chains", arguments: {} });
    const chains = JSON.parse(text(r)) as { id: string; fork: boolean }[];
    expect(chains.find((c) => c.id === "mainnet")?.fork).toBe(false);
    expect(chains.find((c) => c.id === "mainnet-fork")?.fork).toBe(true);
  });

  test("errors come back as tool errors, recorded with their message", async () => {
    const bad = await client.callTool({ name: "get_pending_action", arguments: { id: "nope" } });
    expect(bad.isError).toBe(true);
    const missing = await client.callTool({
      name: "get_pending_action",
      arguments: { id: "pa_aaaaaaaaaaaa" },
    });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toContain("no action pa_aaaaaaaaaaaa");
    const noRpc = await client.callTool({
      name: "get_quote",
      arguments: { tokenIn: "ETH", tokenOut: "USDC", amount: "1" },
    });
    expect(noRpc.isError).toBe(true);
    expect(text(noRpc)).toContain("rpc.mainnet");
    expect(h.app.store.listToolRecords("conv-1").at(-1)?.status).toBe("error");
  });

  test("pause_autopilot only tightens, and the log names the agent", async () => {
    const r = await client.callTool({
      name: "pause_autopilot",
      arguments: { reason: "odd prices" },
    });
    expect(r.isError).toBeFalsy();
    expect(h.app.policy().paused).toBe(true);
    const entry = h.app.store.listActivity({ types: ["autopilot.pause"] })[0];
    expect(entry).toMatchObject({ source: "agent", detail: { reason: "odd prices" } });
    h.app.store.setPolicy({ ...h.app.policy(), paused: false });
  });

  test("list_activity returns recent entries", async () => {
    const r = await client.callTool({ name: "list_activity", arguments: { limit: 5 } });
    expect(JSON.parse(text(r)).length).toBeGreaterThan(0);
  });

  test("other token families are refused at /mcp", async () => {
    const owner = h.app.tokens.issue("owner");
    const relay = h.app.tokens.issue("relay", session.sessionId);
    for (const token of [owner, relay]) {
      const res = await h.call("POST", "/mcp", {
        token,
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });
      expect(res.status).toBe(403);
    }
    expect((await h.call("POST", "/mcp", { body: {} })).status).toBe(401);
  });

  test("a sealed wallet answers every tool with the sealed message", async () => {
    h.app.wallet.seal();
    const r = await client.callTool({ name: "list_chains", arguments: {} });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe(SEALED_MESSAGE);
    await h.app.wallet.login(PASSWORD);
  });

  test("ending the session revokes its token", async () => {
    const other = h.app.openSession("conv-2");
    const c = await connect(other.sessionToken);
    expect((await c.callTool({ name: "list_chains", arguments: {} })).isError).toBeFalsy();
    h.app.closeSession(other.sessionId);
    await expect(c.callTool({ name: "list_chains", arguments: {} })).rejects.toThrow();
    await c.close().catch(() => undefined);
  });
});

describe("tool results never carry vault values", () => {
  let h: Harness;
  const SECRET = "https://rpc.example/v2/very-secret-key-0123456789";

  beforeAll(async () => {
    h = await startDaemon();
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    await h.app.wallet.vault().set("rpc.mainnet", SECRET);
  });
  afterAll(async () => {
    await h.cleanup();
  });

  test("error text is redacted and data with a secret is withheld", async () => {
    const leaky = [
      defineTool({
        name: "throws",
        tier: "read",
        description: "",
        input: z.object({}),
        handler: async () => {
          throw new Error(`request to ${SECRET} failed`);
        },
      }),
      defineTool({
        name: "returns",
        tier: "read",
        description: "",
        input: z.object({}),
        handler: async () => ({ text: "ok", data: { url: SECRET } }),
      }),
    ];
    const ctx = { app: h.app, sessionId: "s", conversationId: "c" };
    const thrown = await callTool(ctx, leaky, "throws", {});
    expect(thrown.ok).toBe(false);
    expect(thrown.text).toContain("[redacted]");
    expect(thrown.text).not.toContain("very-secret-key");
    const returned = await callTool(ctx, leaky, "returns", {});
    expect(returned.ok).toBe(false);
    expect(returned.text).toContain("withheld");
    expect(JSON.stringify(h.app.store.listToolRecords("c"))).not.toContain("very-secret-key");
  });
});
