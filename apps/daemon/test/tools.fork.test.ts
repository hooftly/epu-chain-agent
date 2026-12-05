import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Address, ChartSpec } from "@epu-chain/shared";
import { callTool } from "../src/mcp/registry.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

// Local only, like swap.fork.test.ts: needs ETH_MAINNET and anvil. The saved Trading API key is
// a marker: a fork never uses it.
const upstream = process.env.ETH_MAINNET;
const apiKey = "trading-api-key-marker-not-used-on-forks";
const anvil = Bun.which("anvil");
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;

describe.skipIf(!upstream || !anvil)("every tool against an anvil fork", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let h: Harness;
  let account: Address;
  let ctx: { app: Harness["app"]; sessionId: string; conversationId: string };

  const call = async (name: string, args: unknown) => {
    const out = await callTool(ctx, TOOLS, name, args);
    if (!out.ok) throw new Error(`${name}: ${out.text}`);
    return out.record.data as Record<string, unknown>;
  };

  beforeAll(async () => {
    proc = Bun.spawn(
      [anvil as string, "--port", String(port), "--silent", "--fork-url", upstream as string],
      { stdout: "ignore", stderr: "ignore" },
    );
    for (let i = 0; i < 300; i++) {
      const ok = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      }).catch(() => null);
      if (ok?.ok) break;
      await Bun.sleep(100);
    }
    h = await startDaemon();
    const setup = await h.app.wallet.setup({
      mode: "create",
      name: "fork",
      password: PASSWORD,
      forkOnly: true,
    });
    account = setup.address;
    await h.app.wallet.login(PASSWORD);
    await h.app.wallet.vault().set("rpc.mainnet-fork", url);
    await h.app.wallet.vault().set("rpc.mainnet", upstream as string);
    await h.app.wallet.vault().set("uniswap.tradingApiKey", apiKey as string);
    await h.app.activate("mainnet-fork", "ui");
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "anvil_setBalance",
        params: [account, "0x1BC16D674EC80000"], // 2 ETH
      }),
    });
    const s = h.app.openSession("conv-fork");
    ctx = { app: h.app, sessionId: s.sessionId, conversationId: "conv-fork" };
  }, 60_000);

  afterAll(async () => {
    await h?.cleanup();
    proc?.kill();
  });

  test("get_portfolio values ETH at a Uniswap spot price", async () => {
    const p = await call("get_portfolio", {});
    const eth = (p.holdings as { symbol: string; amount: string; valueUsd: number }[]).find(
      (x) => x.symbol === "ETH",
    );
    expect(eth?.amount).toBe("2");
    expect(eth?.valueUsd).toBeGreaterThan(100);
    expect(p.totalUsd).toBeGreaterThan(100);
    expect(String(p.priceSource)).toContain("USDC");
    // Every asset counted is named, held or not: ETH first, then the profile's tokens.
    expect(p.tracked).toEqual([
      "ETH",
      "WETH",
      "USDC",
      "USDT",
      "DAI",
      "WBTC",
      "UNI",
      "LINK",
      "wstETH",
      "AAVE",
    ]);
  }, 60_000);

  test("get_portfolio reads another chain without switching", async () => {
    const p = await call("get_portfolio", { chain: "mainnet" });
    expect(p.chain).toBe("mainnet");
    expect(h.app.status().activeProfile?.id).toBe("mainnet-fork");
  }, 60_000);

  test("find_token by symbol and by address", async () => {
    const bySymbol = await call("find_token", { query: "usd" });
    expect((bySymbol.matches as { symbol: string }[]).map((m) => m.symbol)).toContain("USDC");
    const byAddress = await call("find_token", { query: USDC.toLowerCase() });
    expect((byAddress.matches as { decimals: number }[])[0]?.decimals).toBe(6);
  }, 60_000);

  test("find_pools lists v3 pools with the deepest marked", async () => {
    const p = await call("find_pools", { tokenA: "ETH", tokenB: "USDC" });
    const pools = p.pools as { deepest: boolean; feePct: number }[];
    expect(pools.length).toBeGreaterThan(1);
    expect(pools.filter((x) => x.deepest).length).toBe(1);
    expect((p.spot as { price: number }).price).toBeGreaterThan(100);
    // Each pool's last day of swaps, read from its events and valued in USD. On v3 every swap
    // pays the pool's fee, so the fees are the volume times it.
    type Day = {
      hours: number;
      swaps: number;
      volumeUsd: number;
      feesUsd: number;
      lpFeesUsd: number;
    } | null;
    const deep = (p.pools as { deepest: boolean; feePct: number; last24h: Day }[]).find(
      (x) => x.deepest,
    );
    const day = deep?.last24h;
    if (!deep || !day) throw new Error("the deepest pool's last day was not read");
    expect(day.hours).toBeGreaterThan(20);
    expect(day.hours).toBeLessThan(28);
    expect(day.swaps).toBeGreaterThan(0);
    expect(day.volumeUsd).toBeGreaterThan(0);
    expect(Math.abs(day.feesUsd / day.volumeUsd / (deep.feePct / 100) - 1)).toBeLessThan(0.01);
    // Liquidity providers keep the fee less any protocol fee.
    expect(day.lpFeesUsd).toBeGreaterThan(0);
    expect(day.lpFeesUsd).toBeLessThanOrEqual(day.feesUsd);
    // On v4 they keep the pool's LP fee; a protocol fee is charged on top of it.
    const v4 = p.v4Pools as { feePct: number; last24h: Day }[];
    const traded = v4.find((x) => (x.last24h?.swaps ?? 0) > 10)?.last24h;
    const tier = v4.find((x) => x.last24h === traded)?.feePct;
    if (!traded || tier === undefined) throw new Error("no v4 ETH/USDC pool traded");
    expect(Math.abs(traded.lpFeesUsd / traded.volumeUsd / (tier / 100) - 1)).toBeLessThan(0.01);
    expect(traded.feesUsd).toBeGreaterThanOrEqual(traded.lpFeesUsd);
  }, 120_000);

  test("get_quote returns a quote in human units", async () => {
    const q = await call("get_quote", { tokenIn: "ETH", tokenOut: "USDC", amount: "0.1" });
    expect(q.amountIn).toBe("0.1");
    expect(Number(q.amountOut)).toBeGreaterThan(10);
    expect(Number(q.minimumOut)).toBeLessThanOrEqual(Number(q.amountOut));
  }, 60_000);

  test("get_price_history returns 48 samples over past blocks", async () => {
    const hist = await call("get_price_history", { base: "WETH", window: "24h" });
    const samples = hist.samples as { block: bigint; price: number }[];
    expect(samples.length).toBe(48);
    expect(samples.every((s) => s.price > 100)).toBe(true);
    expect(Number(hist.toBlock) - Number(hist.fromBlock)).toBeGreaterThan(5_000);
  }, 120_000);

  test("show_chart builds every chart kind from fresh reads", async () => {
    const allocation = (await call("show_chart", { kind: "allocation" })) as unknown as ChartSpec;
    expect(allocation.series[0]?.points.map((p) => p.x)).toContain("ETH");
    const history = (await call("show_chart", {
      kind: "price_history",
      params: { base: "ETH", window: "1h" },
    })) as unknown as ChartSpec;
    expect(history.series[0]?.points.length).toBe(48);
    const breakdown = (await call("show_chart", {
      kind: "quote_breakdown",
      params: { tokenIn: "ETH", tokenOut: "USDC", amount: "0.1" },
    })) as unknown as ChartSpec;
    expect(breakdown.series[0]?.points.length).toBeGreaterThanOrEqual(3);
  }, 120_000);

  test("prepare_swap proposes, get_pending_action reports, nothing is signed", async () => {
    const prepared = await call("prepare_swap", {
      tokenIn: "ETH",
      tokenOut: "USDC",
      amount: "0.05",
    });
    expect(prepared.status).toBe("awaiting_approval");
    expect(prepared.violations).toEqual([]);
    expect(prepared.simulation).toBe("passed");
    const read = await call("get_pending_action", { id: prepared.id });
    expect(read.status).toBe("awaiting_approval");
    expect(read.txHashes).toEqual([]);
  }, 120_000);

  test("list_activity shows the proposal, and no record holds a secret", async () => {
    const log = (await call("list_activity", { limit: 10 })) as unknown as { type: string }[];
    expect(log.map((e) => e.type)).toContain("action.prepared");
    const records = JSON.stringify(h.app.store.listToolRecords("conv-fork"));
    expect(records).not.toContain(apiKey as string);
    expect(records).not.toContain(upstream as string);
  });
});
