import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Address } from "@epu-chain/shared";
import { parseAbi } from "viem";
import { prepareSwap } from "../src/actions/prepare.ts";
import { approve, submitPrepared } from "../src/actions/runner.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

// Local only. Load the private RPC file and the Trading API key in the same shell, e.g.
//   set -a; . <rpc file>; set +a; UNISWAP_API_KEY=... bun test swap.fork
// Neither value is printed. The fork key is created fresh and marked fork-only.
const upstream = process.env.ETH_MAINNET;
const apiKey = process.env.UNISWAP_API_KEY;
const anvil = Bun.which("anvil");
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

describe.skipIf(!upstream || !apiKey || !anvil)(
  "end-to-end swaps on an anvil fork of mainnet",
  () => {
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
        {
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      for (let i = 0; i < 300; i++) {
        if (await rpc("eth_chainId", []).catch(() => null)) break;
        await Bun.sleep(100);
      }
      h = await startDaemon();
      account = (
        await h.app.wallet.setup({
          mode: "create",
          name: "fork",
          password: PASSWORD,
          forkOnly: true,
        })
      ).address;
      await h.app.wallet.login(PASSWORD);
      await h.app.wallet.vault().set("rpc.mainnet-fork", url);
      await h.app.wallet.vault().set("uniswap.tradingApiKey", apiKey as string);
      await h.app.activate("mainnet-fork", "ui");
      await rpc("anvil_setBalance", [account, "0x8AC7230489E80000"]); // 10 ETH
    }, 60_000);

    afterAll(async () => {
      await h?.cleanup();
      proc?.kill();
    });

    const usdcBalance = async () => {
      const { client } = await h.app.activeChain();
      return client.readContract({
        address: USDC,
        abi: ERC20,
        functionName: "balanceOf",
        args: [account],
      });
    };

    test("ETH to USDC: prepared, checked, approved with a one-time unlock, confirmed", async () => {
      const prepared = await prepareSwap(
        h.app,
        { tokenIn: "ETH", tokenOut: "USDC", amount: "0.02", side: "exactIn" },
        null,
      );
      expect(prepared.decoded.map((d) => d.kind)).toEqual(["routerExecute"]);
      expect(prepared.sim.ok).toBe(true);
      expect(prepared.policy).toEqual({ ok: true, violations: [] });
      expect((prepared.sim.deltas[USDC] ?? 0n) >= prepared.summary.minimumOut).toBe(true);

      const waiting = submitPrepared(h.app, prepared, "agent");
      expect(waiting.status).toBe("awaiting_approval");
      const { done } = await approve(h.app, waiting.id, PASSWORD, "ui");
      const final = await done;
      expect(final.status).toBe("confirmed");
      expect(final.txHashes.length).toBe(1);
      expect(h.app.wallet.state).toBe("locked");
      expect(await usdcBalance()).toBeGreaterThanOrEqual(prepared.summary.minimumOut);
    }, 120_000);

    test("USDC to ETH: approval, onchain permit and swap all decode, simulate and confirm", async () => {
      const usdc = await usdcBalance();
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
      expect(prepared.sim.ok).toBe(true);
      expect(prepared.policy).toEqual({ ok: true, violations: [] });
      expect(prepared.sim.foreignApprovals).toEqual([]);

      const waiting = submitPrepared(h.app, prepared, "agent");
      const { done } = await approve(h.app, waiting.id, PASSWORD, "ui");
      const final = await done;
      expect(final.status).toBe("confirmed");
      expect(final.txHashes.length).toBe(3);
      expect(await usdcBalance()).toBeLessThan(usdc);
    }, 180_000);

    test("Autopilot signs a passing action without asking", async () => {
      const p = h.app.policy();
      h.app.store.setPolicy({ ...p, approvalMode: "autopilot" });
      await h.app.wallet.unlock(PASSWORD, null);
      const prepared = await prepareSwap(
        h.app,
        { tokenIn: "ETH", tokenOut: "USDC", amount: "0.01", side: "exactIn" },
        null,
      );
      const submitted = submitPrepared(h.app, prepared, "agent");
      // The violations are part of the comparison so that a refusal says why.
      expect({ status: submitted.status, violations: submitted.policy.violations }).toEqual({
        status: "auto_approved",
        violations: [],
      });
      let status = submitted.status;
      for (
        let i = 0;
        i < 120 && !["confirmed", "failed", "refused_by_policy"].includes(status);
        i++
      ) {
        await Bun.sleep(250);
        status = h.app.store.getAction(submitted.id)?.status ?? status;
      }
      expect(status).toBe("confirmed");
      h.app.wallet.lock();
      h.app.store.setPolicy(p);
    }, 120_000);

    test("the activity log has the whole trail and no secret", () => {
      const types = h.app.store.listActivity({ limit: 1000 }).map((e) => e.type);
      for (const t of [
        "action.prepared",
        "action.approved",
        "action.submitted",
        "action.confirmed",
      ] as const) {
        expect(types).toContain(t);
      }
      const all = JSON.stringify(h.app.store.listActivity({ limit: 1000 }));
      expect(all).not.toContain(apiKey as string);
      expect(all).not.toContain(url);
      expect(h.app.store.spentSince(0)).toBeGreaterThan(0);
    });

    test("an action prepared for one keystore is never signed by another", async () => {
      const prepared = await prepareSwap(
        h.app,
        { tokenIn: "ETH", tokenOut: "USDC", amount: "0.01", side: "exactIn" },
        null,
      );
      const waiting = submitPrepared(h.app, prepared, "agent");
      expect({ status: waiting.status, violations: waiting.policy.violations }).toMatchObject({
        status: "awaiting_approval",
      });
      // While it waits, the owner adds a second fork-only keystore and switches to it.
      const call = async (method: string, path: string, token: string | null, body: unknown) =>
        h.fetch(`http://127.0.0.1:4870${path}`, {
          method,
          headers: {
            host: "127.0.0.1:4870",
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
      const login = await call("POST", "/api/owner/login", null, { password: PASSWORD });
      const { ownerToken } = (await login.json()) as { ownerToken: string };
      const keystore = { mode: "create", name: "second", password: PASSWORD, forkOnly: true };
      expect((await call("POST", "/api/owner/keystores", ownerToken, keystore)).status).toBe(201);
      const switchTo = (name: string) =>
        call("POST", "/api/owner/keystores/active", ownerToken, {
          name,
          currentPassword: PASSWORD,
          newPassword: PASSWORD,
        });
      expect((await switchTo("second")).status).toBe(200);
      expect(h.app.wallet.account()).not.toBe(account);

      const { done } = await approve(h.app, waiting.id, PASSWORD, "ui");
      const final = await done;
      expect(final.status).toBe("refused_by_policy");
      expect(final.txHashes).toEqual([]);
      const refusal = h.app.store
        .listActivity({ types: ["action.refused"] })
        .find((e) => e.actionId === waiting.id);
      expect(String(refusal?.detail.reason)).toContain("not the account this action is for");
      expect((await switchTo("fork")).status).toBe(200);
    }, 120_000);

    test("a mainnet profile never pairs with this fork-only key", async () => {
      await expect(
        h.app.wallet.signTransaction(h.app.profile("mainnet"), {
          chainId: 1,
          type: "eip1559",
          to: account,
          value: 0n,
          nonce: 0,
          gas: 21_000n,
          maxFeePerGas: 1n,
          maxPriorityFeePerGas: 1n,
        }),
      ).rejects.toThrow();
    });
  },
);
