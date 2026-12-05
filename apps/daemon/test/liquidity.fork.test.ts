import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Address, PendingAction } from "@epu-chain/shared";
import { findV3Pools } from "@epu-chain/uniswap";
import {
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  keccak256,
  maxUint256,
  parseAbi,
  parseEther,
  parseUnits,
  toHex,
} from "viem";
import {
  checkPool,
  prepareAdd,
  prepareOpen,
  prepareRebalance,
  prepareRemove,
} from "../src/actions/liquidity.ts";
import { approve, submitPrepared } from "../src/actions/runner.ts";
import { positionsView, savedV4Ids } from "../src/mcp/positions.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

// Liquidity actions on an Anvil fork of mainnet (Req 24.5–24.11). Local only: needs ETH_MAINNET
// and anvil. The URL is handed to anvil and never printed. The Policy keeps its default caps of
// $100 a transaction and $500 a day, so Autopilot signing deposits of thousands of dollars shows
// that liquidity counts nothing toward them.
const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const NPM = "0xC36442b4a4522E871399CD717aBDD847Ab11FE88" as Address;
const SWAP_ROUTER_02 = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" as Address;
const FUNDER = "0x00000000000000000000000000000000000f0bde" as Address;
const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const OWNER_OF = parseAbi(["function ownerOf(uint256) view returns (address)"]);
const ROUTER = parseAbi([
  "struct Params { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(Params params) payable returns (uint256)",
]);
const SLOT0 = parseAbi([
  "function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)",
]);
const FINAL = new Set(["confirmed", "failed", "refused_by_policy", "rejected", "expired"]);

describe.skipIf(!upstream || !anvil)("liquidity actions on an anvil fork", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let h: Harness;
  let account: Address;
  let v3Id: string;
  let v4Id: string;

  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message ?? "failed"}`);
    return body.result;
  };
  const client = async () => (await h.app.activeChain()).client;
  const balance = async (token: Address) =>
    (await client()).readContract({
      address: token,
      abi: ERC20,
      functionName: "balanceOf",
      args: [account],
    });
  const settled = async (id: string): Promise<PendingAction> => {
    for (let i = 0; i < 600; i++) {
      const a = h.app.store.getAction(id);
      if (a && FINAL.has(a.status)) return a;
      await Bun.sleep(100);
    }
    throw new Error(`action ${id} did not settle`);
  };
  /** Submit a prepared action and expect Autopilot to sign it within the default caps. */
  const autopilot = async (prepared: PendingAction) => {
    const a = submitPrepared(h.app, prepared, "agent");
    expect({ status: a.status, violations: a.policy.violations }).toEqual({
      status: "auto_approved",
      violations: [],
    });
    const done = await settled(a.id);
    if (done.status !== "confirmed") {
      const why = h.app.store
        .listActivity({})
        .filter((e) => JSON.stringify(e).includes(a.id))
        .map((e) => JSON.stringify(e, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
      throw new Error(`${done.status} ${done.policy.violations.join(",")}: ${why.join("\n")}`);
    }
    return done;
  };
  const position = async (version: "v3" | "v4", id: string) =>
    (await positionsView(h.app, undefined, version === "v4" ? [BigInt(id)] : [])).positions.find(
      (p) => p.version === version && p.id === id,
    );
  /** Send a call from the impersonated funder and wait for it. */
  const funderSend = async (to: Address, data: Hex) => {
    // A dry run first, so a revert reports its reason.
    await rpc("eth_call", [{ from: FUNDER, to, data }, "latest"]);
    // A fixed gas limit: a swap crossing many ticks can need more than the estimate.
    const hash = (await rpc("eth_sendTransaction", [
      { from: FUNDER, to, data, gas: toHex(5_000_000) },
    ])) as Hex;
    const r = await (await client()).waitForTransactionReceipt({ hash });
    expect(r.status).toBe("success");
  };
  const setBalance = async (token: Address, who: Address, slot: bigint, amount: bigint) => {
    const key = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, slot]),
    );
    await rpc("anvil_setStorageAt", [token, key, toHex(amount, { size: 32 })]);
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
    await rpc("anvil_setBalance", [account, toHex(parseEther("10"))]);
    await setBalance(USDC, account, 9n, parseUnits("20000", 6));
    await setBalance(WETH, account, 3n, parseEther("5"));
    // Autopilot, with the default caps; deposits are limited only by a later test.
    h.app.store.setPolicy({
      ...h.app.policy(),
      approvalMode: "autopilot",
      autopilotDepositDailyUsd: 1_000_000,
    });
    await h.app.wallet.unlock(PASSWORD, null);

    await rpc("anvil_impersonateAccount", [FUNDER]);
    await rpc("anvil_setBalance", [FUNDER, toHex(parseEther("10"))]);
    await setBalance(WETH, FUNDER, 3n, parseEther("5000"));
    for (const t of [WETH, USDC]) {
      await funderSend(
        t,
        encodeFunctionData({
          abi: ERC20,
          functionName: "approve",
          args: [SWAP_ROUTER_02, maxUint256],
        }),
      );
    }
  }, 90_000);

  afterAll(async () => {
    await h?.cleanup();
    proc?.kill();
  });

  /** The funder swaps in one v3 pool, which earns its liquidity fees. */
  const funderSwap = (tokenIn: Address, tokenOut: Address, fee: number, amount: bigint) =>
    funderSend(
      SWAP_ROUTER_02,
      encodeFunctionData({
        abi: ROUTER,
        functionName: "exactInputSingle",
        args: [
          {
            tokenIn,
            tokenOut,
            fee,
            recipient: FUNDER,
            amountIn: amount,
            amountOutMinimum: 0n,
            sqrtPriceLimitX96: 0n,
          },
        ],
      }),
    );
  const sellWeth = (fee: number, amount: bigint) => funderSwap(WETH, USDC, fee, amount);
  /**
   * Sell WETH into a pool and buy it back with everything that brought: the pool earns fees both
   * ways and its price returns to about where it was. Nothing arbitrages a fork, so a pool left
   * pushed would cross the market for every later deposit.
   */
  const roundTrip = async (fee: number, amount: bigint) => {
    await sellWeth(fee, amount);
    const usdc = await (await client()).readContract({
      address: USDC,
      abi: ERC20,
      functionName: "balanceOf",
      args: [FUNDER],
    });
    await funderSwap(USDC, WETH, fee, usdc);
  };

  test("Autopilot opens a v3 position worth far more than the caps, paid to the account", async () => {
    const wethBefore = await balance(WETH);
    const a = await autopilot(
      await prepareOpen(
        h.app,
        {
          tokenA: "WETH",
          tokenB: "USDC",
          version: "v3",
          feePct: 0.05,
          range: { percent: 5 },
          amountA: "1",
        },
        "s",
      ),
    );
    expect(a.kind).toBe("liquidity");
    const s = a.kind === "liquidity" ? a.summary : null;
    expect(s).toMatchObject({
      op: "open",
      version: "v3",
      manager: NPM,
      symbol0: "USDC",
      symbol1: "WETH",
    });
    // Checked against the market, quoted onchain on a fork; the pool's price is inside the band.
    expect(s?.market?.source).toBe("direct");
    expect(s?.market?.low).toBeLessThanOrEqual(s?.price as number);
    expect(s?.market?.high).toBeGreaterThanOrEqual(s?.price as number);
    expect(s?.poolShare).toBeGreaterThan(0);
    // The approval went to the position manager, and nothing more than 1 WETH left.
    expect(a.decoded.map((d) => d.kind)).toEqual(["erc20Approve", "erc20Approve", "liquidity"]);
    expect(wethBefore - (await balance(WETH))).toBeLessThanOrEqual(parseEther("1"));

    const view = await positionsView(h.app);
    const p = view.positions.find((x) => x.version === "v3");
    expect(p).toMatchObject({ pair: "WETH/USDC", inRange: true, feePct: 0.05 });
    expect(p?.valueUsd).toBeGreaterThan(1_000);
    v3Id = p?.id as string;
    const owner = await (await client()).readContract({
      address: NPM,
      abi: OWNER_OF,
      functionName: "ownerOf",
      args: [BigInt(v3Id)],
    });
    expect(owner).toBe(account);
  }, 180_000);

  test("adds to the v3 position from one token's amount", async () => {
    const before = await position("v3", v3Id);
    await autopilot(
      await prepareAdd(
        h.app,
        { version: "v3", positionId: v3Id, token: "USDC", amount: "500" },
        "s",
      ),
    );
    const after = await position("v3", v3Id);
    expect(BigInt(after?.liquidity ?? 0)).toBeGreaterThan(BigInt(before?.liquidity ?? 0));
  }, 180_000);

  test("collects the fees a swap through the pool earned, leaving the liquidity", async () => {
    await roundTrip(500, parseEther("200"));
    const before = await position("v3", v3Id);
    expect(Number(before?.fees0) + Number(before?.fees1)).toBeGreaterThan(0);
    const wethBefore = await balance(WETH);
    const a = await autopilot(
      await prepareRemove(h.app, { version: "v3", positionId: v3Id, percent: null }, "s"),
    );
    expect(a.kind === "liquidity" && a.summary.op).toBe("collect");
    expect(await balance(WETH)).toBeGreaterThan(wethBefore);
    const after = await position("v3", v3Id);
    expect(after?.liquidity).toBe(before?.liquidity as string);
    expect(Number(after?.fees1)).toBe(0);
  }, 180_000);

  test("removes half of the v3 position, paying both tokens to the account", async () => {
    const before = await position("v3", v3Id);
    const [usdc, weth] = [await balance(USDC), await balance(WETH)];
    await autopilot(
      await prepareRemove(h.app, { version: "v3", positionId: v3Id, percent: 50 }, "s"),
    );
    const after = await position("v3", v3Id);
    const half = BigInt(before?.liquidity ?? 0) / 2n;
    expect(BigInt(after?.liquidity ?? 0) - half).toBeLessThanOrEqual(1n);
    expect((await balance(USDC)) > usdc || (await balance(WETH)) > weth).toBe(true);
  }, 180_000);

  test("opens a v4 ETH/USDC position, saves its ID, adds to it and closes it", async () => {
    // check_pool reads the v4 pool's last day from the PoolManager's events, and values a
    // deposit of native ETH, so its fees a day and yearly rate are estimated.
    const checked = await checkPool(h.app, {
      tokenA: "ETH",
      tokenB: "USDC",
      version: "v4",
      feePct: 0.05,
      range: { percent: 3 },
      amountA: "0.5",
    });
    expect(checked.last24h?.swaps).toBeGreaterThan(0);
    expect(checked.last24h?.lpFeesUsd).toBeLessThanOrEqual(checked.last24h?.feesUsd ?? 0);
    expect(checked.deposit.valueUsd).toBeGreaterThan(0);
    expect(checked.deposit.fees?.feesPerDayUsd).toBeGreaterThan(0);
    const ethBefore = await (await client()).getBalance({ address: account });
    const opened = await autopilot(
      await prepareOpen(
        h.app,
        {
          tokenA: "ETH",
          tokenB: "USDC",
          version: "v4",
          feePct: 0.05,
          range: { percent: 3 },
          amountA: "0.5",
        },
        "s",
      ),
    );
    // Native ETH needs no approval; USDC goes through Permit2.
    expect(opened.decoded.map((d) => d.kind)).toEqual([
      "erc20Approve",
      "permit2Approve",
      "liquidity",
    ]);
    const spent = ethBefore - (await (await client()).getBalance({ address: account }));
    // All of the 0.5 ETH given goes in at the current price, as on v3, plus gas.
    expect(spent).toBeGreaterThan(parseEther("0.499"));
    expect(spent).toBeLessThan(parseEther("0.51"));
    const saved = savedV4Ids(h.app, "mainnet-fork", account);
    expect(saved.length).toBe(1);
    v4Id = String(saved[0]);
    const p = await position("v4", v4Id);
    expect(p).toMatchObject({ pair: "ETH/USDC", inRange: true, hooks: null });

    await autopilot(
      await prepareAdd(
        h.app,
        { version: "v4", positionId: v4Id, token: "ETH", amount: "0.1" },
        "s",
      ),
    );
    const added = await position("v4", v4Id);
    expect(BigInt(added?.liquidity ?? 0)).toBeGreaterThan(BigInt(p?.liquidity ?? 0));

    const usdcBefore = await balance(USDC);
    await autopilot(
      await prepareRemove(h.app, { version: "v4", positionId: v4Id, percent: 100 }, "s"),
    );
    expect(await balance(USDC)).toBeGreaterThan(usdcBefore);
    // Closed: it holds nothing, so it is counted but no longer listed.
    const view = await positionsView(h.app);
    expect(view.positions.some((x) => x.version === "v4")).toBe(false);
    expect(view.closed.v4).toBe(1);
  }, 240_000);

  test("past the Autopilot deposit limit, a deposit waits for the owner, who may sign it", async () => {
    const DAY = 86_400_000;
    // The v3 position opened above was worth more than $1,000, and counts toward the limit.
    const deposited = h.app.store.depositedSince(Date.now() - DAY);
    expect(deposited).toBeGreaterThan(1_000);
    const before = h.app.policy();
    h.app.store.setPolicy({ ...before, autopilotDepositDailyUsd: deposited + 1 });
    try {
      const prepared = await prepareOpen(
        h.app,
        {
          tokenA: "WETH",
          tokenB: "USDC",
          version: "v3",
          feePct: 0.05,
          range: { percent: 5 },
          amountA: "0.01",
        },
        "s",
      );
      const a = submitPrepared(h.app, prepared, "agent");
      expect({ status: a.status, violations: a.policy.violations }).toEqual({
        status: "awaiting_approval",
        violations: ["depositLimitExceeded"],
      });
      const { done } = await approve(h.app, a.id, undefined, "ui");
      expect((await done).status).toBe("confirmed");
      // Counted too: the owner's deposit, 0.01 WETH and the USDC to match, adds about $30.
      const after = h.app.store.depositedSince(Date.now() - DAY);
      expect(after - deposited).toBeGreaterThan(5);
      expect(after - deposited).toBeLessThan(50);
    } finally {
      h.app.store.setPolicy(before);
    }
  }, 180_000);

  /** Run with the Autopilot deposit limit raised: earlier deposits have used up the day's. */
  const unlimited = async <T>(run: () => Promise<T>) => {
    const before = h.app.policy();
    h.app.store.setPolicy({ ...before, autopilotDepositDailyUsd: 1_000_000 });
    try {
      return await run();
    } finally {
      h.app.store.setPolicy(before);
    }
  };

  test("rebalances the v3 position above the price: removes it, swaps USDC for WETH, opens the range", async () => {
    const before = await position("v3", v3Id);
    if (!before) throw new Error("no v3 position");
    const [usdc, weth] = [await balance(USDC), await balance(WETH)];
    // A range mostly above the price holds mostly WETH, so most of the USDC is swapped for it.
    const range = { min: before.price * 0.995, max: before.price * 1.06 };
    const a = await unlimited(async () =>
      autopilot(await prepareRebalance(h.app, { version: "v3", positionId: v3Id, range }, "s")),
    );
    const s = a.kind === "liquidity" ? a.summary : null;
    expect(s?.op).toBe("rebalance");
    expect(String(s?.tokenId)).toBe(v3Id);
    expect(s?.rebalance?.fromTickLower).toBe(before.tickLower);
    expect(s?.rebalance?.swap).toMatchObject({ tokenIn: USDC, tokenOut: WETH, symbolIn: "USDC" });
    expect(s?.market?.source).toBe("direct");
    // One action: the removal first, the new position last, one swap between.
    const kinds = a.decoded.map((d) => d.kind);
    expect([kinds[0], kinds.at(-1)]).toEqual(["liquidity", "liquidity"]);
    expect(kinds.filter((k) => k === "routerExecute")).toHaveLength(1);
    // The old position is empty; the new one holds the range asked for, around the price, and
    // nearly all of the value.
    expect(await position("v3", v3Id)).toBeUndefined();
    const moved = (await positionsView(h.app)).positions.find(
      (p) => p.version === "v3" && p.tickLower === s?.tickLower && p.tickUpper === s?.tickUpper,
    );
    expect(moved).toMatchObject({ pair: "WETH/USDC", inRange: true });
    expect(moved?.valueUsd).toBeGreaterThan((before.valueUsd ?? 0) * 0.97);
    // What the new position did not take came back to the account.
    expect(await balance(USDC)).toBeGreaterThanOrEqual(usdc);
    expect(await balance(WETH)).toBeGreaterThanOrEqual(weth);
    v3Id = moved?.id as string;
  }, 240_000);

  test("rebalances a v4 ETH/USDC position below the price, swapping ETH and saving the new ID", async () => {
    await unlimited(async () =>
      autopilot(
        await prepareOpen(
          h.app,
          {
            tokenA: "ETH",
            tokenB: "USDC",
            version: "v4",
            feePct: 0.05,
            range: { percent: 3 },
            amountA: "0.3",
          },
          "s",
        ),
      ),
    );
    const saved = savedV4Ids(h.app, "mainnet-fork", account);
    const id = String(saved.at(-1));
    const before = await position("v4", id);
    if (!before) throw new Error("no v4 position");
    const usdc = await balance(USDC);
    // A range mostly below the price holds mostly USDC, so most of the ETH is swapped for it.
    const range = { min: before.price * 0.94, max: before.price * 1.005 };
    const a = await unlimited(async () =>
      autopilot(await prepareRebalance(h.app, { version: "v4", positionId: id, range }, "s")),
    );
    const s = a.kind === "liquidity" ? a.summary : null;
    expect(s?.rebalance?.swap).toMatchObject({
      tokenIn: "0x0000000000000000000000000000000000000000",
      tokenOut: USDC,
      symbolIn: "ETH",
    });
    // The swap is paid in ETH sent with it, so it needs no approval.
    const swap = a.decoded.find((d) => d.kind === "routerExecute");
    expect(swap?.kind === "routerExecute" && BigInt(swap.value) > 0n).toBe(true);
    // The new position's ID is read from the receipt and saved, so it is listed.
    const now = savedV4Ids(h.app, "mainnet-fork", account).map(String);
    const added = now.filter((x) => !saved.map(String).includes(x));
    expect(added).toHaveLength(1);
    const moved = await position("v4", added[0] as string);
    expect(moved).toMatchObject({
      pair: "ETH/USDC",
      inRange: true,
      tickLower: s?.tickLower,
      tickUpper: s?.tickUpper,
    });
    expect(await position("v4", id)).toBeUndefined();
    expect(await balance(USDC)).toBeGreaterThanOrEqual(usdc);
  }, 300_000);

  test("a position the account does not own is refused by name", async () => {
    await expect(
      prepareRemove(h.app, { version: "v3", positionId: "1", percent: 50 }, "s"),
    ).rejects.toThrow("this account does not own v3 position #1");
    await expect(
      prepareAdd(h.app, { version: "v4", positionId: "1", token: "ETH", amount: "0.1" }, "s"),
    ).rejects.toThrow("this account does not own v4 position #1");
  }, 60_000);

  test("opening in a pool pushed off the market price is refused", async () => {
    // The 1% USDC/WETH pool is thin: selling WETH into it pushes its price far from the 0.05%
    // pool's. The market quote for the deposit then routes the other way through the deep pool.
    const c = await client();
    const profile = (await h.app.activeChain()).profile;
    const pools = await findV3Pools(c, profile, USDC, WETH);
    const thin = pools.find((p) => p.fee === 10_000);
    const deep = pools.find((p) => p.fee === 500);
    if (!thin || !deep) throw new Error("no 1% or 0.05% USDC/WETH pool");
    const spot = async (address: Address) => {
      const [sqrt] = await c.readContract({ address, abi: SLOT0, functionName: "slot0" });
      return (Number(sqrt) / 2 ** 96) ** 2;
    };
    // Before the push, check_pool finds the deep pool at the market, with its reserves.
    const ask = { tokenA: "WETH", tokenB: "USDC", version: "v3" as const, amountA: "0.1" };
    const atMarket = await checkPool(h.app, { ...ask, feePct: 0.05, range: { percent: 5 } });
    expect(atMarket).toMatchObject({
      pool: { pair: "WETH/USDC", version: "v3", feePct: 0.05, id: deep.address },
      base: "WETH",
      quote: "USDC",
      withinMarket: true,
      market: { source: "direct" },
      deposit: { inRange: true },
    });
    expect(atMarket.offMarketPct).toBeLessThanOrEqual(atMarket.tolerancePct);
    expect(atMarket.reserves?.map((r) => Number(r.amount) > 0)).toEqual([true, true]);
    expect(atMarket.deposit.poolSharePct).toBeGreaterThan(0);
    // The deep pool traded over the last day, so the deposit's share of its fees is estimated.
    expect(atMarket.last24h?.swaps).toBeGreaterThan(0);
    expect(atMarket.last24h?.lpFeesUsd).toBeGreaterThan(0);
    expect(atMarket.deposit.valueUsd).toBeGreaterThan(0);
    expect(atMarket.deposit.fees?.feesPerDayUsd).toBeGreaterThan(0);
    expect(atMarket.deposit.fees?.aprPct).toBeGreaterThan(0);
    for (let i = 0; i < 10; i++) {
      if (Math.abs((await spot(thin.address)) / (await spot(deep.address)) - 1) > 0.05) break;
      await sellWeth(10_000, parseEther("100"));
    }
    expect(Math.abs((await spot(thin.address)) / (await spot(deep.address)) - 1)).toBeGreaterThan(
      0.05,
    );
    // After it, the thin pool is off the market by more than its fee and the slippage limit allow.
    const off = await checkPool(h.app, { ...ask, feePct: 1, range: { percent: 10 } });
    expect(off.withinMarket).toBe(false);
    expect(off.offMarketPct).toBeGreaterThan(off.tolerancePct);
    await expect(
      prepareOpen(
        h.app,
        {
          tokenA: "WETH",
          tokenB: "USDC",
          version: "v3",
          feePct: 1,
          range: { percent: 10 },
          amountA: "0.1",
        },
        "s",
      ),
    ).rejects.toThrow(/% from the market's .*quoted by the direct route/);
  }, 240_000);
});
