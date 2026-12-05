import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type ActionOf,
  type PendingAction,
  SAFETY_VIOLATIONS,
  type Violation,
} from "@epu-chain/shared";
import { type GateInput, signGate } from "../src/actions/gate.ts";
import { approve, reject, submitPrepared, sweepExpired } from "../src/actions/runner.ts";
import { actionView } from "../src/mcp/views.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

describe("Property 4: sign gate truth table", () => {
  /** The property as written in the design, independent of signGate's structure. */
  function spec(i: GateInput): boolean {
    const approved =
      i.approver === "owner" ||
      (i.approvalMode === "autopilot" && !i.paused && i.violations.length === 0);
    return (
      approved &&
      i.wallet === "unlocked" &&
      i.now < i.expiresAt &&
      i.simOk &&
      !i.violations.some((v) => SAFETY_VIOLATIONS.has(v)) &&
      i.keystoreForkOnly === i.profileFork &&
      i.signerMatches
    );
  }

  test("every combination agrees with the property", () => {
    const violationSets: Violation[][] = [
      [],
      ["perTxCapExceeded"],
      ["unexpectedSpender"],
      ["dailyCapExceeded", "expired"],
    ];
    let checked = 0;
    let allowed = 0;
    for (const approver of ["owner", "autopilot"] as const)
      for (const approvalMode of ["ask", "autopilot"] as const)
        for (const paused of [false, true])
          for (const wallet of ["sealed", "locked", "unlocked"] as const)
            for (const expired of [false, true])
              for (const simOk of [true, false])
                for (const violations of violationSets)
                  for (const keystoreForkOnly of [false, true])
                    for (const profileFork of [false, true])
                      for (const signerMatches of [true, false]) {
                        const input: GateInput = {
                          approver,
                          approvalMode,
                          paused,
                          wallet,
                          now: expired ? 2_000 : 1_000,
                          expiresAt: 2_000,
                          simOk,
                          violations,
                          keystoreForkOnly,
                          profileFork,
                          signerMatches,
                        };
                        const got = signGate(input).ok;
                        if (got !== spec(input))
                          throw new Error(`mismatch for ${JSON.stringify(input)}`);
                        checked++;
                        if (got) allowed++;
                      }
    expect(checked).toBe(2 * 2 * 2 * 3 * 2 * 2 * 4 * 2 * 2 * 2);
    // Owner: 2 modes × 2 pause states × 2 sets without safety violations × 2 fork pairings.
    // Autopilot: autopilot mode, unpaused, no violations, × 2 fork pairings.
    expect(allowed).toBe(16 + 2);
  });

  test("the refusal says why", () => {
    const base: GateInput = {
      approver: "owner",
      approvalMode: "ask",
      paused: false,
      wallet: "unlocked",
      now: 1,
      expiresAt: 2,
      simOk: true,
      violations: [],
      keystoreForkOnly: true,
      profileFork: true,
      signerMatches: true,
    };
    expect(signGate(base)).toEqual({ ok: true });
    expect(signGate({ ...base, signerMatches: false })).toEqual({
      ok: false,
      reason: "the active keystore is not the account this action is for",
    });
    expect(signGate({ ...base, wallet: "locked" })).toEqual({
      ok: false,
      reason: "the wallet is locked",
    });
    expect(signGate({ ...base, approver: "autopilot" })).toEqual({
      ok: false,
      reason: "Autopilot is off",
    });
  });
});

describe("runner decisions", () => {
  const MANAGER = "0x00000000000000000000000000000000000000c3" as const;
  const TOKEN = "0x00000000000000000000000000000000000000b7" as const;
  let h: Harness;
  let n = 0;
  const action = (over: Partial<ActionOf<"swap">> = {}): ActionOf<"swap"> => ({
    id: `pa_${String(n++).padStart(12, "a")}`.replace(/[0-9]/g, "b").slice(0, 15),
    sessionId: null,
    profileId: "mainnet",
    account: "0x00000000000000000000000000000000000000a1",
    kind: "swap",
    summary: {
      side: "exactIn",
      tokenIn: "0x0000000000000000000000000000000000000000",
      tokenOut: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
      symbolIn: "ETH",
      symbolOut: "USDC",
      decimalsIn: 18,
      decimalsOut: 6,
      amountIn: 1n,
      amountOut: 1n,
      minimumOut: 1n,
      priceImpactPct: null,
      gasFeeUsd: null,
      route: null,
      source: "tradingApi",
    },
    steps: [
      {
        to: "0x00000000000000000000000000000000000000a1",
        from: "0x00000000000000000000000000000000000000a1",
        data: "0x",
        value: 0n,
        chainId: 1,
      },
    ],
    decoded: [],
    quote: null,
    sim: {
      ok: true,
      blockNumber: 1n,
      gasUsed: [],
      deltas: {},
      foreignApprovals: [],
      nftTransfers: [],
      stepDeltas: [],
    },
    policy: { ok: true, violations: [] },
    status: "prepared",
    tokens: {},
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
    txHashes: [],
    ...over,
  });

  beforeAll(async () => {
    h = await startDaemon();
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
  });
  afterAll(async () => {
    await h.cleanup();
  });

  test("a safety violation is refused outright", () => {
    const a = submitPrepared(
      h.app,
      action({ policy: { ok: false, violations: ["unexpectedOutflow"] } }),
    );
    expect(a.status).toBe("refused_by_policy");
  });

  test("Ask mode waits for the owner, even when every check passes", () => {
    expect(submitPrepared(h.app, action()).status).toBe("awaiting_approval");
  });

  test("Autopilot waits when locked or paused", async () => {
    const p = h.app.policy();
    h.app.store.setPolicy({ ...p, approvalMode: "autopilot" });
    expect(submitPrepared(h.app, action()).status).toBe("awaiting_approval");
    h.app.store.setPolicy({ ...p, approvalMode: "autopilot", paused: true });
    await h.app.wallet.unlock(PASSWORD, null);
    expect(submitPrepared(h.app, action()).status).toBe("awaiting_approval");
    h.app.wallet.lock();
    h.app.store.setPolicy(p);
  });

  test("two approvals racing on a locked wallet start one signing", async () => {
    const waiting = submitPrepared(h.app, action());
    expect(h.app.wallet.state).toBe("locked");
    const before = h.app.store.listActivity({ types: ["action.approved"] }).length;
    const results = await Promise.allSettled([
      approve(h.app, waiting.id, PASSWORD, "ui"),
      approve(h.app, waiting.id, PASSWORD, "cli"),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toContain("already being approved");
    const won = results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{
      done: Promise<PendingAction>;
    }>;
    await won.value.done;
    expect(h.app.store.listActivity({ types: ["action.approved"] }).length).toBe(before + 1);
    // The one-time unlock ends with the signing.
    expect(h.app.wallet.state).toBe("locked");
  });

  test("an action rejected while the password is checked is not approved", async () => {
    const waiting = submitPrepared(h.app, action());
    const pending = approve(h.app, waiting.id, PASSWORD, "ui");
    reject(h.app, waiting.id, "cli");
    await expect(pending).rejects.toThrow("is rejected");
    expect(h.app.store.getAction(waiting.id)?.status).toBe("rejected");
    expect(h.app.wallet.state).toBe("locked");
  });

  test("approving needs a waiting, unexpired action without safety violations", async () => {
    const waiting = submitPrepared(
      h.app,
      action({ policy: { ok: false, violations: ["perTxCapExceeded"] } }),
    );
    await expect(approve(h.app, waiting.id, undefined, "ui")).rejects.toThrow("locked");
    const stale = submitPrepared(h.app, action({ expiresAt: Date.now() - 1 }));
    await expect(approve(h.app, stale.id, PASSWORD, "ui")).rejects.toThrow("expired");
    expect(h.app.store.getAction(stale.id)?.status).toBe("expired");
  });

  test("an approval that cannot execute ends failed, and a one-time unlock locks again", async () => {
    const waiting = submitPrepared(h.app, action());
    const { action: approved, done } = await approve(h.app, waiting.id, PASSWORD, "ui");
    expect(approved.status).toBe("approved");
    const final = await done;
    // No RPC is configured, so execution cannot reach the chain.
    expect(final.status).toBe("failed");
    expect(h.app.wallet.state).toBe("locked");
    const failed = h.app.store.listActivity({ types: ["action.failed"] })[0];
    expect(String(failed?.detail.reason)).toContain("rpc.mainnet");
  });

  test("a contract outside the allowlist waits for the owner instead of being refused", () => {
    const profile = h.app.profiles.get("mainnet");
    const v4Manager = profile?.uniswap.v4PositionManager;
    const usdc = profile?.tokens.find((t) => t.symbol === "USDC")?.address;
    if (!v4Manager || !usdc) throw new Error("the mainnet profile names a v4 manager and USDC");
    const a = submitPrepared(
      h.app,
      action({
        policy: {
          ok: false,
          violations: ["contractNotAllowed", "tokenNotAllowed"],
          additions: {
            chains: [],
            contracts: [v4Manager, MANAGER],
            tokens: [usdc, TOKEN],
            recipients: [],
          },
        },
        tokens: {
          [usdc]: { symbol: "USDC", decimals: 6, listed: true },
          // Any contract can call itself "ETH", so this symbol is not passed on.
          [TOKEN]: { symbol: "ETH", decimals: 18, listed: false },
        },
      }),
    );
    expect(a.status).toBe("awaiting_approval");
    // The agent is told what is missing, by name where the profile names it, so it can explain
    // the wait without guessing what a contract is.
    const view = actionView(a, profile);
    expect(view.notInPolicy?.contracts).toEqual([
      { address: v4Manager, name: "Uniswap v4 PositionManager" },
      { address: MANAGER },
    ]);
    expect(view.notInPolicy?.tokens).toEqual([
      { address: usdc, symbol: "USDC" },
      { address: TOKEN },
    ]);
    expect(view.next).toContain("approve it once, or allow it from now on");
    const mismatched = submitPrepared(
      h.app,
      action({ policy: { ok: false, violations: ["unexpectedCall"] } }),
    );
    expect(mismatched.status).toBe("refused_by_policy");
  });

  test("approving and always allowing adds what the action needs, with the password", async () => {
    const needs = { chains: [], contracts: [MANAGER], tokens: [TOKEN], recipients: [] };
    const waiting = () =>
      submitPrepared(
        h.app,
        action({
          policy: {
            ok: false,
            violations: ["contractNotAllowed", "tokenNotAllowed"],
            additions: needs,
          },
        }),
      );
    const before = h.app.policy();
    const has = (list: readonly string[] | undefined, a: string) =>
      (list ?? []).some((x) => x.toLowerCase() === a.toLowerCase());

    // Without the password, or with a wrong one, nothing is added and nothing approved.
    await h.app.wallet.unlock(PASSWORD, null);
    const a = waiting();
    await expect(approve(h.app, a.id, undefined, "ui", { remember: true })).rejects.toThrow(
      "needs the password",
    );
    await expect(approve(h.app, a.id, "wrong password", "ui", { remember: true })).rejects.toThrow(
      "wrong password",
    );
    expect(h.app.policy()).toEqual(before);
    expect(h.app.store.getAction(a.id)?.status).toBe("awaiting_approval");

    const { action: approved, done } = await approve(h.app, a.id, PASSWORD, "ui", {
      remember: true,
    });
    expect(approved.status).toBe("approved");
    await done;
    const after = h.app.policy();
    expect(has(after.allowedContracts.mainnet, MANAGER)).toBe(true);
    expect(has(after.allowedTokens.mainnet, TOKEN)).toBe(true);
    const change = h.app.store.listActivity({ types: ["policy.change"] })[0];
    expect(change?.actionId).toBe(a.id);
    expect(change?.detail).toEqual({
      loosening: true,
      fields: ["allowedTokens", "allowedContracts"],
    });
    h.app.wallet.lock();

    // Approving once leaves the Policy as it is.
    h.app.store.setPolicy(before);
    const once = waiting();
    const { done: onceDone } = await approve(h.app, once.id, PASSWORD, "ui");
    await onceDone;
    expect(h.app.policy()).toEqual(before);
  });

  test("always allowing needs something to add, and a name for a new recipient", async () => {
    const plain = submitPrepared(
      h.app,
      action({ policy: { ok: false, violations: ["perTxCapExceeded"] } }),
    );
    await expect(approve(h.app, plain.id, PASSWORD, "ui", { remember: true })).rejects.toThrow(
      "nothing added",
    );
    const send = submitPrepared(
      h.app,
      action({
        policy: {
          ok: false,
          violations: ["recipientNotSaved"],
          additions: { chains: [], contracts: [], tokens: [], recipients: [TOKEN] },
        },
      }),
    );
    await expect(approve(h.app, send.id, PASSWORD, "ui", { remember: true })).rejects.toThrow(
      "name the recipient",
    );
    const { done } = await approve(h.app, send.id, PASSWORD, "ui", {
      remember: true,
      recipientLabel: " Savings ",
    });
    await done;
    expect(h.app.policy().recipients).toContainEqual({ address: TOKEN, label: "Savings" });
  });

  test("reject and expiry sweeping", () => {
    const a = submitPrepared(h.app, action());
    expect(reject(h.app, a.id, "cli").status).toBe("rejected");
    expect(() => reject(h.app, a.id, "cli")).toThrow();
    const b = submitPrepared(h.app, action({ expiresAt: Date.now() + 50 }));
    expect(sweepExpired(h.app, Date.now() + 100)).toBeGreaterThanOrEqual(1);
    expect(h.app.store.getAction(b.id)?.status).toBe("expired");
  });
});
