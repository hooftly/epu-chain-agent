import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Address } from "@epu-chain/shared";
import { parseAbi, parseUnits } from "viem";
import { prepareSwap, quoteSwap } from "../src/actions/prepare.ts";
import { approve, submitPrepared } from "../src/actions/runner.ts";
import { quoteView } from "../src/mcp/views.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

/** A policy check with nothing to report. */
const PASSES = {
  ok: true,
  violations: [],
  additions: { chains: [], contracts: [], tokens: [], recipients: [] },
};

// Swaps without a Trading API key: quoted onchain and built by the Daemon. Local only. Load the
// private RPC file in the same shell, e.g.
//   set -a; . <rpc file>; set +a; bun test direct.fork
// The URL is not printed. No Trading API key is set. The fork key is created fresh and marked
// fork-only.
const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const UNI = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as Address;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

describe.skipIf(!upstream || !anvil)("swaps without a Trading API key on an anvil fork", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let h: Harness;
  let account: Address;

  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return ((await res.json()) as { result: unknown }).result;
  };

  beforeAll(async () => {
    proc = Bun.spawn(
      [anvil as string, "--port", String(port), "--silent", "--fork-url", upstream as string],
      { stdout: "ignore", stderr: "ignore" },
    );
    for (let i = 0; i < 300; i++) {
      if (await rpc("eth_chainId", []).catch(() => null)) break;
      await Bun.sleep(100);
    }
    h = await startDaemon();
    account = (
      await h.app.wallet.setup({ mode: "create", name: "fork", password: PASSWORD, forkOnly: true })
    ).address;
    await h.app.wallet.login(PASSWORD);
    await h.app.wallet.vault().set("rpc.mainnet-fork", url);
    await h.app.activate("mainnet-fork", "ui");
    await rpc("anvil_setBalance", [account, "0x8AC7230489E80000"]); // 10 ETH
  }, 60_000);

  afterAll(async () => {
    await h?.cleanup();
    proc?.kill();
  });

  const balanceOf = async (token: Address) => {
    const { client } = await h.app.activeChain();
    return client.readContract({
      address: token,
      abi: ERC20,
      functionName: "balanceOf",
      args: [account],
    });
  };
  const ethBalance = async () =>
    (await h.app.activeChain()).client.getBalance({ address: account });

  /** Submit as the agent, approve once with the password, and wait for the result. */
  const run = async (prepared: Awaited<ReturnType<typeof prepareSwap>>) => {
    const waiting = submitPrepared(h.app, prepared, "agent");
    expect(waiting.status).toBe("awaiting_approval");
    const { done } = await approve(h.app, waiting.id, PASSWORD, "ui");
    return done;
  };

  test("without a key, quotes come from the pools and say so", async () => {
    expect(h.app.tradingApi()).toBeNull();
    const q = await quoteSwap(h.app, {
      tokenIn: "ETH",
      tokenOut: "USDC",
      amount: "1",
      side: "exactIn",
    });
    expect(q.api).toBeNull();
    expect(q.quote.source).toBe("direct");
    const view = quoteView(q, "exactIn");
    expect(view.quotedBy).toBe("direct");
    expect(view.source).toContain("Uniswap v3 quoter");
    expect(view.needsPermit).toBeNull();
    expect(q.quote.routeString).toMatch(/^\[v3\] 100\.00% = \[/);
  }, 60_000);

  test("ETH to USDC, exact in: one router call, checked, approved and confirmed", async () => {
    const prepared = await prepareSwap(
      h.app,
      { tokenIn: "ETH", tokenOut: "USDC", amount: "0.02", side: "exactIn" },
      null,
    );
    expect(prepared.summary.source).toBe("direct");
    expect(prepared.quote?.requestId).toBeNull();
    expect(prepared.decoded.map((d) => d.kind)).toEqual(["routerExecute"]);
    expect(prepared.sim.revertReason).toBeUndefined();
    expect(prepared.sim.ok).toBe(true);
    expect(prepared.policy).toEqual(PASSES);
    expect((prepared.sim.deltas[USDC] ?? 0n) >= prepared.summary.minimumOut).toBe(true);
    const final = await run(prepared);
    expect(final.status).toBe("confirmed");
    expect(final.txHashes.length).toBe(1);
    expect(await balanceOf(USDC)).toBeGreaterThanOrEqual(prepared.summary.minimumOut);
  }, 120_000);

  test("ETH to USDC, exact out: buys exactly the amount and refunds unused ETH", async () => {
    const before = await balanceOf(USDC);
    const ethBefore = await ethBalance();
    const prepared = await prepareSwap(
      h.app,
      { tokenIn: "ETH", tokenOut: "USDC", amount: "25", side: "exactOut" },
      null,
    );
    expect(prepared.decoded.map((d) => d.kind)).toEqual(["routerExecute"]);
    expect(prepared.sim.revertReason).toBeUndefined();
    expect(prepared.policy).toEqual(PASSES);
    const sent = prepared.steps[0]?.value ?? 0n;
    expect(sent).toBeGreaterThan(prepared.summary.amountIn);
    const final = await run(prepared);
    expect(final.status).toBe("confirmed");
    expect((await balanceOf(USDC)) - before).toBe(parseUnits("25", 6));
    // Less gas, what left the account is exactly the quoted input: the margin sent was refunded.
    const { client } = await h.app.activeChain();
    const receipt = await client.getTransactionReceipt({
      hash: final.txHashes[0] as `0x${string}`,
    });
    const gas = receipt.gasUsed * receipt.effectiveGasPrice;
    expect(ethBefore - (await ethBalance()) - gas).toBe(prepared.summary.amountIn);
  }, 120_000);

  test("USDC to ETH, exact in: approves Permit2, permits the router, swaps", async () => {
    const usdc = await balanceOf(USDC);
    const ethBefore = await ethBalance();
    const half = (Number(usdc) / 2 / 1e6).toFixed(6);
    const prepared = await prepareSwap(
      h.app,
      { tokenIn: "USDC", tokenOut: "ETH", amount: half, side: "exactIn" },
      null,
    );
    expect(prepared.decoded.map((d) => d.kind)).toEqual([
      "erc20Approve",
      "permit2Approve",
      "routerExecute",
    ]);
    expect(prepared.sim.revertReason).toBeUndefined();
    expect(prepared.sim.ok).toBe(true);
    expect(prepared.policy).toEqual(PASSES);
    expect(prepared.sim.foreignApprovals).toEqual([]);
    const final = await run(prepared);
    expect(final.status).toBe("confirmed");
    expect(final.txHashes.length).toBe(3);
    expect(await balanceOf(USDC)).toBe(usdc - parseUnits(half, 6));
    expect(await ethBalance()).toBeGreaterThan(ethBefore);
  }, 180_000);

  test("USDC to UNI, exact out: Permit2 is already approved, so only the router is permitted", async () => {
    const before = await balanceOf(UNI);
    const prepared = await prepareSwap(
      h.app,
      { tokenIn: "USDC", tokenOut: "UNI", amount: "1", side: "exactOut" },
      null,
    );
    expect(prepared.decoded.map((d) => d.kind)).toEqual(["permit2Approve", "routerExecute"]);
    expect(prepared.policy).toEqual(PASSES);
    const final = await run(prepared);
    expect(final.status).toBe("confirmed");
    expect((await balanceOf(UNI)) - before).toBe(parseUnits("1", 18));
  }, 180_000);

  test("USDC to ETH, exact out: unwraps exactly the amount bought", async () => {
    const usdc = await balanceOf(USDC);
    const ethBefore = await ethBalance();
    const prepared = await prepareSwap(
      h.app,
      { tokenIn: "USDC", tokenOut: "ETH", amount: "0.001", side: "exactOut" },
      null,
    );
    // The last Permit2 allowance was for the previous swap's maximum, so a new one is needed.
    expect(prepared.decoded.map((d) => d.kind)).toEqual(["permit2Approve", "routerExecute"]);
    expect(prepared.sim.revertReason).toBeUndefined();
    expect(prepared.policy).toEqual(PASSES);
    const final = await run(prepared);
    expect(final.status).toBe("confirmed");
    const { client } = await h.app.activeChain();
    let gas = 0n;
    for (const hash of final.txHashes) {
      const r = await client.getTransactionReceipt({ hash: hash as `0x${string}` });
      gas += r.gasUsed * r.effectiveGasPrice;
    }
    expect((await ethBalance()) - ethBefore + gas).toBe(parseUnits("0.001", 18));
    expect(usdc - (await balanceOf(USDC))).toBe(prepared.summary.amountIn);
  }, 180_000);

  test("UNI to USDC, exact in: a new input token gets both approvals", async () => {
    const usdc = await balanceOf(USDC);
    const prepared = await prepareSwap(
      h.app,
      { tokenIn: "UNI", tokenOut: "USDC", amount: "1", side: "exactIn" },
      null,
    );
    expect(prepared.decoded.map((d) => d.kind)).toEqual([
      "erc20Approve",
      "permit2Approve",
      "routerExecute",
    ]);
    expect(prepared.sim.revertReason).toBeUndefined();
    expect(prepared.policy).toEqual(PASSES);
    const final = await run(prepared);
    expect(final.status).toBe("confirmed");
    expect(await balanceOf(UNI)).toBe(0n);
    expect((await balanceOf(USDC)) - usdc).toBeGreaterThanOrEqual(prepared.summary.minimumOut);
  }, 180_000);

  test("a quote that moves the price past the limit is refused before anything is prepared", async () => {
    // Thousands of ETH move the UNI pools well past the 5% limit.
    await expect(
      quoteSwap(h.app, { tokenIn: "ETH", tokenOut: "UNI", amount: "3000", side: "exactIn" }),
    ).rejects.toThrow(/moves the price [\d.]+% for this amount, more than the 5% allowed/);
    // A small one barely moves it, and says by how much.
    const { quote } = await quoteSwap(h.app, {
      tokenIn: "ETH",
      tokenOut: "UNI",
      amount: "0.1",
      side: "exactIn",
    });
    expect(quote.priceImpactPct).not.toBeNull();
    expect(quote.priceImpactPct as number).toBeLessThan(1);
  }, 60_000);

  test("the activity log has the trail and no RPC URL", () => {
    const events = h.app.store.listActivity({ limit: 1000 });
    expect(events.filter((e) => e.type === "action.confirmed").length).toBe(6);
    expect(JSON.stringify(events)).not.toContain(url);
  });
});
