import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Address, PendingAction } from "@epu-chain/shared";
import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbi,
  parseEther,
  parseUnits,
  toHex,
} from "viem";
import { approve, reject, submitPrepared } from "../src/actions/runner.ts";
import { prepareCall, prepareRevoke, prepareSend, prepareWrap } from "../src/actions/wallet.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

// Wallet tools on an Anvil fork of mainnet (Req 23). Local only. Load the private RPC file in the
// same shell, e.g.
//   set -a; . <rpc file>; set +a; bun test wallet-tools.fork
// The URL is not printed. The fork key is created fresh and marked fork-only.
const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const UNI = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const VITALIK = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" as Address;
const FRIEND = "0x00000000000000000000000000000000000f7e4d" as Address;
const STRANGER = "0x0000000000000000000000000000000000057a9e" as Address;
const SPENDER = "0x00000000000000000000000000000000005be4de" as Address;
const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const FINAL = new Set(["confirmed", "failed", "refused_by_policy", "rejected", "expired"]);

describe.skipIf(!upstream || !anvil)("wallet tools on an anvil fork", () => {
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
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message ?? "failed"}`);
    return body.result;
  };
  const client = async () => (await h.app.activeChain()).client;
  const tokenBalance = async (token: Address, who: Address) =>
    (await client()).readContract({
      address: token,
      abi: ERC20,
      functionName: "balanceOf",
      args: [who],
    });
  const tool = async (name: string, args: unknown) => {
    const t = TOOLS.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t.handler({ app: h.app, sessionId: "s", conversationId: "c" }, t.input.parse(args));
  };
  /** Wait for an action Autopilot or the owner is signing to reach a final status. */
  const settled = async (id: string): Promise<PendingAction> => {
    for (let i = 0; i < 600; i++) {
      const a = h.app.store.getAction(id);
      if (a && FINAL.has(a.status)) return a;
      await Bun.sleep(100);
    }
    throw new Error(`action ${id} did not settle`);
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
    // 1,000 USDC: USDC keeps balances in mapping slot 9.
    const slot = keccak256(
      encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [account, 9n]),
    );
    await rpc("anvil_setStorageAt", [USDC, slot, toHex(parseUnits("1000", 6), { size: 32 })]);
    const p = h.app.policy();
    h.app.store.setPolicy({
      ...p,
      approvalMode: "autopilot",
      perTxCapUsd: 10_000,
      dailyCapUsd: 50_000,
      recipients: [{ address: FRIEND, label: "Friend" }],
    });
    await h.app.wallet.unlock(PASSWORD, null);
  }, 60_000);

  afterAll(async () => {
    await h?.cleanup();
    proc?.kill();
  });

  test("Autopilot sends ETH to a saved recipient", async () => {
    const a = submitPrepared(
      h.app,
      await prepareSend(h.app, { token: "ETH", to: FRIEND, amount: "0.1" }, "s"),
    );
    expect(a.status).toBe("auto_approved");
    expect(a.kind === "send" && a.summary.label).toBe("Friend");
    expect(a.decoded[0]?.kind).toBe("nativeTransfer");
    expect((await settled(a.id)).status).toBe("confirmed");
    expect(await (await client()).getBalance({ address: FRIEND })).toBeGreaterThanOrEqual(
      parseEther("0.1"),
    );
  }, 120_000);

  test("a token send to an unsaved address waits for the owner, who approves it", async () => {
    const a = submitPrepared(
      h.app,
      await prepareSend(h.app, { token: "USDC", to: STRANGER, amount: "5" }, "s"),
    );
    expect(a.status).toBe("awaiting_approval");
    expect(a.policy.violations).toEqual(["recipientNotSaved"]);
    expect(a.sim.deltas[USDC]).toBe(-5_000_000n);
    expect(a.tokens[USDC]).toEqual({ symbol: "USDC", decimals: 6, listed: true });
    const { done } = await approve(h.app, a.id, undefined, "ui");
    const final = await done;
    expect(final.status).toBe("confirmed");
    expect(await tokenBalance(USDC, STRANGER)).toBe(5_000_000n);

    const tx = (await tool("get_transaction", { hash: final.txHashes[0] })).data as {
      status: string;
      call: string;
      transfers: { token: string; amount: string }[];
    };
    expect(tx.status).toBe("success");
    expect(tx.call).toBe("erc20Transfer");
    expect(tx.transfers).toContainEqual(expect.objectContaining({ token: "USDC", amount: "5" }));
  }, 120_000);

  test("an ENS name resolves to its address before anything is sent", async () => {
    const a = submitPrepared(
      h.app,
      await prepareSend(h.app, { token: "ETH", to: "vitalik.eth", amount: "0.01" }, "s"),
    );
    expect(a.kind === "send" && a.summary.recipient).toBe(VITALIK);
    expect(a.kind === "send" && a.summary.ensName).toBe("vitalik.eth");
    expect(a.status).toBe("awaiting_approval");
    expect(reject(h.app, a.id, "ui").status).toBe("rejected");
    const named = (await tool("resolve_name", { query: VITALIK })).data as { name: string };
    expect(named.name).toBe("vitalik.eth");
  }, 120_000);

  test("Autopilot wraps and unwraps, and they count nothing toward the caps", async () => {
    const before = await tokenBalance(WETH, account);
    const spent = h.app.store.spentSince(0);
    const wrap = submitPrepared(
      h.app,
      await prepareWrap(h.app, { direction: "wrap", amount: "0.5" }, "s"),
    );
    expect(wrap.status).toBe("auto_approved");
    expect((await settled(wrap.id)).status).toBe("confirmed");
    const unwrap = submitPrepared(
      h.app,
      await prepareWrap(h.app, { direction: "unwrap", amount: "0.2" }, "s"),
    );
    expect((await settled(unwrap.id)).status).toBe("confirmed");
    expect(await tokenBalance(WETH, account)).toBe(before + parseEther("0.3"));
    expect(h.app.store.spentSince(0)).toBe(spent);
  }, 120_000);

  test("an allowance shows up, and Autopilot revokes it", async () => {
    // Grant one outside the App, as a dapp would have.
    await rpc("anvil_impersonateAccount", [account]);
    const hash = (await rpc("eth_sendTransaction", [
      {
        from: account,
        to: USDC,
        data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [SPENDER, 123n] }),
      },
    ])) as `0x${string}`;
    await rpc("anvil_stopImpersonatingAccount", [account]);
    await (await client()).waitForTransactionReceipt({ hash });
    const listed = (await tool("get_allowances", { spender: SPENDER })).data as {
      allowances: { token: string; via: string; amount: string }[];
    };
    expect(listed.allowances).toEqual([
      expect.objectContaining({ token: "USDC", via: "erc20", amount: "0.000123" }),
    ]);
    const a = submitPrepared(
      h.app,
      await prepareRevoke(h.app, { token: "USDC", spender: SPENDER }, "s"),
    );
    expect(a.status).toBe("auto_approved");
    expect(a.sim.foreignApprovals).toEqual([]);
    expect((await settled(a.id)).status).toBe("confirmed");
    const allowance = await (await client()).readContract({
      address: USDC,
      abi: ERC20,
      functionName: "allowance",
      args: [account, SPENDER],
    });
    expect(allowance).toBe(0n);
    await expect(prepareRevoke(h.app, { token: "USDC", spender: SPENDER }, "s")).rejects.toThrow(
      "already zero",
    );
  }, 120_000);

  test("a contract call always waits for the owner, then runs as shown", async () => {
    const a = submitPrepared(
      h.app,
      await prepareCall(
        h.app,
        { to: UNI, signature: "delegate(address)", args: [account], value: "0" },
        "s",
      ),
    );
    expect(a.status).toBe("awaiting_approval");
    expect(a.policy.violations).toEqual(["ownerApprovalOnly"]);
    expect(a.decoded[0]).toMatchObject({
      kind: "contractCall",
      signature: "delegate(address)",
      args: [account],
    });
    const { done } = await approve(h.app, a.id, undefined, "ui");
    expect((await done).status).toBe("confirmed");
    const read = (
      await tool("read_contract", {
        address: UNI,
        signature: "delegates(address)(address)",
        args: [account],
      })
    ).data as { result: string };
    expect(read.result).toBe(account);
  }, 120_000);

  test("a call that spends ETH adds its value to the day's spending", async () => {
    const before = h.app.store.spentSince(0);
    const a = submitPrepared(
      h.app,
      await prepareCall(h.app, { to: WETH, signature: "deposit()", value: "0.01" }, "s"),
    );
    expect(a.status).toBe("awaiting_approval");
    const { done } = await approve(h.app, a.id, undefined, "ui");
    expect((await done).status).toBe("confirmed");
    // 0.01 ETH at the TWAP: more than a dollar, less than a hundred.
    const added = h.app.store.spentSince(0) - before;
    expect(added).toBeGreaterThan(1);
    expect(added).toBeLessThan(100);
  }, 120_000);

  test("a contract call that grants an approval is refused", async () => {
    const a = submitPrepared(
      h.app,
      await prepareCall(
        h.app,
        { to: USDC, signature: "approve(address,uint256)", args: [STRANGER, "1"] },
        "s",
      ),
    );
    expect(a.status).toBe("refused_by_policy");
    expect(a.policy.violations).toContain("foreignApproval");
  }, 120_000);

  test("balances of any address, and view calls with return types", async () => {
    const bal = (await tool("get_balance", { address: STRANGER, token: "USDC" })).data as {
      balances: { token: string; balance: string }[];
    };
    expect(bal.balances).toEqual([expect.objectContaining({ token: "USDC", balance: "5" })]);
    const own = (await tool("get_balance", {})).data as { balances: { token: string }[] };
    expect(own.balances.map((b) => b.token)).toEqual(
      expect.arrayContaining(["ETH", "USDC", "WETH"]),
    );
    const dec = (await tool("read_contract", { address: USDC, signature: "decimals()(uint8)" }))
      .data as {
      result: string;
    };
    expect(dec.result).toBe("6");
  }, 120_000);
});
