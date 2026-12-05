import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PendingAction, PendingActionStatus } from "@epu-chain/shared";
import { actionNote } from "../../src/harness/action-note.ts";
import { EventQueue } from "../../src/harness/launch.ts";
import type { HarnessAdapter } from "../../src/harness/types.ts";
import { Store } from "../../src/store/db.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";

const action = (id: string, status: PendingActionStatus, at = Date.now()) =>
  ({
    id,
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
      source: "direct",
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
    },
    policy: { ok: true, violations: [] },
    status,
    tokens: {},
    createdAt: at,
    expiresAt: at + 600_000,
    txHashes: [],
  }) as unknown as PendingAction;

describe("the action status note", () => {
  test("lists changed proposals first, then those still waiting, by ID, kind and status", () => {
    expect(actionNote([])).toBeNull();
    const note = actionNote([
      { id: "pa_waitingaaaaa", kind: "send", status: "awaiting_approval" },
      { id: "pa_confirmedbbb", kind: "liquidity", status: "confirmed" },
      { id: "pa_rejectedcccc", kind: "swap", status: "rejected" },
    ]) as string;
    const lines = note.split("\n");
    expect(lines[0]).toStartWith("[From the app, not the owner:");
    expect(lines.slice(1)).toEqual([
      "- pa_confirmedbbb (liquidity): confirmed onchain",
      "- pa_rejectedcccc (swap): rejected by the owner",
      "- pa_waitingaaaaa (send): still waiting for the owner",
    ]);
  });

  test("the store returns waiting actions and those changed since, for one conversation", () => {
    const store = Store.open(":memory:");
    const t0 = 1_000_000;
    store.putAction(action("pa_waitingaaaaa", "awaiting_approval", t0), "c1");
    store.putAction(action("pa_expiredwaitx", "awaiting_approval", t0 - 700_000), "c1");
    store.putAction(action("pa_confirmedbbb", "confirmed", t0), "c1");
    store.putAction(action("pa_oldconfirmed", "confirmed", t0), "c1");
    store.putAction(action("pa_otherconvers", "confirmed", t0), "c2");
    store.putAction(action("pa_preparedonly", "refused_by_policy", t0), "c1");
    store.addActivity({
      type: "action.confirmed",
      source: "daemon",
      actionId: "pa_confirmedbbb",
      at: t0 + 10,
    });
    store.addActivity({
      type: "action.confirmed",
      source: "daemon",
      actionId: "pa_oldconfirmed",
      at: t0 - 10,
    });
    store.addActivity({
      type: "action.confirmed",
      source: "daemon",
      actionId: "pa_otherconvers",
      at: t0 + 10,
    });
    store.addActivity({
      type: "action.prepared",
      source: "agent",
      actionId: "pa_preparedonly",
      at: t0 + 10,
    });
    expect(store.actionUpdates("c1", t0, t0 + 20)).toEqual([
      { id: "pa_confirmedbbb", kind: "swap", status: "confirmed" },
      { id: "pa_waitingaaaaa", kind: "swap", status: "awaiting_approval" },
    ]);
  });
});

describe("the note reaches the agent with the owner's next message", () => {
  let h: Harness;
  const sent: string[] = [];
  const recorder: HarnessAdapter = {
    id: "claude-code",
    supports: (s) => s.kind === "subscription" && s.vendor === "anthropic",
    status: async () => ({ installed: true, version: "9.9.9", meetsMinimum: true, signedIn: true }),
    async start() {
      const events = new EventQueue();
      return {
        events,
        nativeId: () => "native-1",
        async send(text) {
          sent.push(text);
          setTimeout(() => events.push({ type: "turn_end" }), 5);
        },
        async interrupt() {},
        async close() {
          events.close();
        },
      };
    },
  };

  beforeAll(async () => {
    h = await startDaemon({ adapters: [recorder] });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
  });
  afterAll(async () => {
    await h.cleanup();
  });

  /** Send, then wait for the turn to end, leaving the clock past this message. */
  const say = async (id: string, text: string) => {
    await h.conversations.send(id, text);
    for (let i = 0; i < 200 && h.conversations.transcript(id).busy; i++) await Bun.sleep(5);
    await Bun.sleep(5);
  };

  test("each change is told once, waiting proposals every time, and the owner's words are kept", async () => {
    const c = h.conversations.create({ kind: "subscription", vendor: "anthropic" });
    const other = h.conversations.create({ kind: "subscription", vendor: "anthropic" });
    await say(c.id, "first");
    expect(sent).toEqual(["first"]);

    // While the owner was away from the chat: one proposal waits, one was approved and confirmed,
    // and one in another conversation was confirmed.
    h.app.store.putAction(action("pa_waitingaaaaa", "awaiting_approval"), c.id);
    h.app.store.putAction(action("pa_confirmedbbb", "confirmed"), c.id);
    h.app.store.putAction(action("pa_otherconvers", "confirmed"), other.id);
    h.app.log("action.approved", "ui", {}, { actionId: "pa_confirmedbbb" });
    h.app.log("action.confirmed", "daemon", {}, { actionId: "pa_confirmedbbb" });
    h.app.log("action.confirmed", "daemon", {}, { actionId: "pa_otherconvers" });
    await Bun.sleep(5);

    await say(c.id, "second");
    const second = sent[1] as string;
    expect(second).toStartWith("[From the app, not the owner:");
    expect(second).toContain("- pa_confirmedbbb (swap): confirmed onchain");
    expect(second).toContain("- pa_waitingaaaaa (swap): still waiting for the owner");
    expect(second).not.toContain("pa_otherconvers");
    expect(second).toEndWith("\n\nsecond");

    await say(c.id, "third");
    expect(sent[2]).not.toContain("pa_confirmedbbb");
    expect(sent[2]).toContain("- pa_waitingaaaaa (swap): still waiting for the owner");

    h.app.store.putAction(action("pa_waitingaaaaa", "rejected"), c.id);
    h.app.log("action.rejected", "ui", {}, { actionId: "pa_waitingaaaaa" });
    await Bun.sleep(5);
    await say(c.id, "fourth");
    expect(sent[3]).toContain("- pa_waitingaaaaa (swap): rejected by the owner");

    await say(c.id, "fifth");
    expect(sent[4]).toBe("fifth");

    // The chat keeps and shows only what the owner wrote.
    expect(
      h.conversations
        .transcript(c.id)
        .messages.filter((m) => m.role === "user")
        .map((m) => m.text),
    ).toEqual(["first", "second", "third", "fourth", "fifth"]);
  });
});
