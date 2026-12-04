import { describe, expect, test } from "bun:test";
import { type Address, NATIVE_TOKEN, type Policy, type SimResult } from "@epu-chain/shared";
import fc from "fast-check";
import {
  autopilotMayApprove,
  evaluate,
  type Intent,
  ownerMayApprove,
  type PolicyInput,
  type PolicyStep,
} from "../src/evaluate.ts";
import { defaultPolicy } from "../src/order.ts";
import { ACCOUNT, mainnet, PERMIT2, strangerArb } from "./fixtures.ts";

const USDC = mainnet.tokens.find((t) => t.symbol === "USDC")?.address as Address;
const WETH = mainnet.wrappedNative;
const FRIEND = "0x00000000000000000000000000000000000000f1" as Address;
const NATIVE = NATIVE_TOKEN as Address;

const policy: Policy = {
  ...defaultPolicy([mainnet]),
  approvalMode: "autopilot",
  recipients: [{ address: FRIEND, label: "Friend" }],
};

function sim(deltas: Record<string, bigint>, extra: Partial<SimResult> = {}): SimResult {
  return {
    ok: true,
    blockNumber: 1n,
    gasUsed: [21_000n],
    deltas,
    foreignApprovals: [],
    nftTransfers: [],
    ...extra,
  };
}

function input(
  intent: Intent,
  steps: PolicyStep[],
  s: SimResult,
  over: Partial<PolicyInput> = {},
): PolicyInput {
  return {
    policy,
    profile: mainnet,
    account: ACCOUNT,
    now: 1_000,
    action: { steps, intent, expiresAt: 2_000 },
    sim: s,
    outflowUsdTwap: 10,
    spentLast24hUsd: 0,
    ...over,
  };
}

const violations = (i: PolicyInput) => evaluate(i).violations;

describe("send", () => {
  const amount = 5_000_000n;
  const intent: Intent = { kind: "send", token: USDC, recipient: FRIEND, amount };
  const step: PolicyStep = {
    to: USDC,
    decoded: { kind: "erc20Transfer", token: USDC, to: FRIEND, amount },
  };
  const ok = input(intent, [step], sim({ [USDC]: -amount }));

  test("a token send to a saved recipient within the caps passes", () => {
    expect(evaluate(ok)).toEqual({ ok: true, violations: [] });
    expect(autopilotMayApprove(policy, evaluate(ok))).toBe(true);
  });

  test("a native send to a saved recipient passes", () => {
    const native: Intent = { kind: "send", token: NATIVE, recipient: FRIEND, amount: 10n };
    const s: PolicyStep = {
      to: FRIEND,
      decoded: { kind: "nativeTransfer", to: FRIEND, amount: 10n },
    };
    expect(violations(input(native, [s], sim({ [NATIVE]: -10n })))).toEqual([]);
  });

  test("an unsaved recipient waits for the owner, who may approve it", () => {
    fc.assert(
      fc.property(strangerArb, (stranger) => {
        const i = input(
          { ...intent, recipient: stranger },
          [{ to: USDC, decoded: { ...step.decoded, to: stranger } as PolicyStep["decoded"] }],
          sim({ [USDC]: -amount }),
        );
        const r = evaluate(i);
        expect(r.violations).toEqual(["recipientNotSaved"]);
        expect(ownerMayApprove(r)).toBe(true);
        expect(autopilotMayApprove(policy, r)).toBe(false);
      }),
      { numRuns: 50 },
    );
  });

  test("a transfer to anyone but the recipient cannot be approved", () => {
    fc.assert(
      fc.property(strangerArb, (stranger) => {
        const native: Intent = { kind: "send", token: NATIVE, recipient: FRIEND, amount: 10n };
        const wrongToken = input(
          intent,
          [{ to: USDC, decoded: { kind: "erc20Transfer", token: USDC, to: stranger, amount } }],
          sim({ [USDC]: -amount }),
        );
        const wrongNative = input(
          native,
          [{ to: stranger, decoded: { kind: "nativeTransfer", to: stranger, amount: 10n } }],
          sim({ [NATIVE]: -10n }),
        );
        for (const i of [wrongToken, wrongNative]) {
          const r = evaluate(i);
          expect(r.violations).toEqual(["unexpectedRecipient"]);
          expect(ownerMayApprove(r)).toBe(false);
        }
      }),
      { numRuns: 50 },
    );
  });

  test("more than the amount, or another token, leaving is refused", () => {
    expect(violations(input(intent, [step], sim({ [USDC]: -(amount + 1n) })))).toEqual([
      "unexpectedOutflow",
    ]);
    expect(violations(input(intent, [step], sim({ [USDC]: -amount, [WETH]: -1n })))).toEqual([
      "unexpectedOutflow",
    ]);
    const bigger = { ...step, decoded: { ...step.decoded, amount: amount + 1n } } as PolicyStep;
    expect(violations(input(intent, [bigger], sim({ [USDC]: -amount })))).toEqual([
      "unexpectedOutflow",
    ]);
  });

  test("the transfer must be on the token sent, in one step", () => {
    const elsewhere = { ...step, to: WETH };
    expect(violations(input(intent, [elsewhere], sim({ [USDC]: -amount })))).toEqual([
      "contractNotAllowed",
    ]);
    expect(violations(input(intent, [step, step], sim({ [USDC]: -amount })))).toEqual([
      "contractNotAllowed",
    ]);
    const asNative = input({ ...intent, token: NATIVE }, [step], sim({}));
    expect(violations(asNative)).toEqual(["contractNotAllowed"]);
  });

  test("the token must be allowed and the value within the caps", () => {
    const noUsdc = {
      ...policy,
      allowedTokens: { mainnet: (policy.allowedTokens.mainnet ?? []).filter((t) => t !== USDC) },
    };
    expect(violations({ ...ok, policy: noUsdc })).toEqual(["tokenNotAllowed"]);
    expect(violations({ ...ok, outflowUsdTwap: policy.perTxCapUsd + 1 })).toEqual([
      "perTxCapExceeded",
    ]);
    expect(violations({ ...ok, spentLast24hUsd: policy.dailyCapUsd })).toEqual([
      "dailyCapExceeded",
    ]);
    expect(violations({ ...ok, outflowUsdTwap: null })).toEqual(["valuationUnavailable"]);
  });

  test("Property 7: a passing send moves at most its amount, only to its recipient", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.bigInt({ min: 0n, max: 10n ** 12n }),
        fc.constantFrom(FRIEND, ACCOUNT, USDC),
        fc.bigInt({ min: -(10n ** 6n), max: 10n ** 6n }),
        (sent, decodedAmount, to, wethDelta) => {
          const i = input(
            intent,
            [
              {
                to: USDC,
                decoded: { kind: "erc20Transfer", token: USDC, to, amount: decodedAmount },
              },
            ],
            sim({ [USDC]: -sent, [WETH]: wethDelta }),
          );
          if (!evaluate(i).ok) return;
          expect(to).toBe(FRIEND);
          expect(sent <= amount && decodedAmount === amount).toBe(true);
          expect(wethDelta >= 0n).toBe(true);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("call", () => {
  const target = "0x00000000000000000000000000000000000000c1" as Address;
  const intent: Intent = { kind: "call", target, value: 0n };
  const step: PolicyStep = {
    to: target,
    decoded: {
      kind: "contractCall",
      to: target,
      selector: "0x12345678",
      signature: "poke()",
      args: [],
      value: 0n,
    },
  };

  test("always waits for the owner, who may approve it", () => {
    const r = evaluate(input(intent, [step], sim({ [USDC]: -1n, [WETH]: 5n })));
    expect(r.violations).toEqual(["ownerApprovalOnly"]);
    expect(ownerMayApprove(r)).toBe(true);
    expect(autopilotMayApprove(policy, r)).toBe(false);
  });

  test("any outflow is allowed, NFTs included, but counts toward the caps", () => {
    const nftOut = sim(
      { [USDC]: -1n },
      { nftTransfers: [{ contract: target, tokenId: 1n, direction: "out" }] },
    );
    expect(violations(input(intent, [step], nftOut))).toEqual(["ownerApprovalOnly"]);
    expect(violations(input(intent, [step], nftOut, { outflowUsdTwap: null }))).toEqual([
      "valuationUnavailable",
      "ownerApprovalOnly",
    ]);
  });

  test("a call that grants any approval cannot be approved", () => {
    const r = evaluate(
      input(intent, [step], sim({}, { foreignApprovals: [{ token: USDC, spender: target }] })),
    );
    expect(r.violations).toEqual(["foreignApproval", "ownerApprovalOnly"]);
    expect(ownerMayApprove(r)).toBe(false);
  });

  test("the step must be the call shown, with its value", () => {
    const moreValue = { ...step, decoded: { ...step.decoded, value: 1n } } as PolicyStep;
    expect(violations(input(intent, [moreValue], sim({})))).toContain("contractNotAllowed");
    const elsewhere = { ...step, to: USDC };
    expect(violations(input(intent, [elsewhere], sim({})))).toContain("contractNotAllowed");
  });
});

describe("revoke", () => {
  const spender = "0x00000000000000000000000000000000000000d1" as Address;
  const intent: Intent = { kind: "revoke", token: USDC, spender, via: "erc20" };
  const step: PolicyStep = {
    to: USDC,
    decoded: { kind: "erc20Approve", token: USDC, spender, amount: 0n },
  };

  test("an approval of zero passes and counts nothing toward the caps", () => {
    const i = input(intent, [step], sim({}), { outflowUsdTwap: null, spentLast24hUsd: 1e9 });
    expect(evaluate(i)).toEqual({ ok: true, violations: [] });
  });

  test("a Permit2 revoke passes", () => {
    const p2: Intent = { ...intent, via: "permit2" };
    const s: PolicyStep = {
      to: PERMIT2,
      decoded: { kind: "permit2Approve", token: USDC, spender, amount: 0n, expiration: 0 },
    };
    expect(violations(input(p2, [s], sim({})))).toEqual([]);
    expect(violations(input(p2, [{ ...s, to: USDC }], sim({})))).toEqual(["contractNotAllowed"]);
  });

  test("anything but zero, to the spender named, is refused", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 2n ** 256n - 1n }), strangerArb, (amount, other) => {
        const raise = { ...step, decoded: { ...step.decoded, amount } } as PolicyStep;
        expect(violations(input(intent, [raise], sim({})))).toEqual(["unexpectedSpender"]);
        const elsewhere = { ...step, decoded: { ...step.decoded, spender: other } } as PolicyStep;
        expect(violations(input(intent, [elsewhere], sim({})))).toEqual(["unexpectedSpender"]);
      }),
      { numRuns: 50 },
    );
  });

  test("nothing may leave the account", () => {
    expect(violations(input(intent, [step], sim({ [USDC]: -1n })))).toEqual(["unexpectedOutflow"]);
  });

  test("a token the owner has not allowed waits for the owner", () => {
    fc.assert(
      fc.property(strangerArb, (token) => {
        const other: Intent = { ...intent, token };
        const s = { to: token, decoded: { ...step.decoded, token } } as PolicyStep;
        const i = input(other, [s], sim({}));
        expect(violations(i)).toEqual(["tokenNotAllowed"]);
        expect(ownerMayApprove(evaluate(i))).toBe(true);
        expect(autopilotMayApprove(policy, evaluate(i))).toBe(false);
      }),
      { numRuns: 50 },
    );
  });
});

describe("wrap and unwrap", () => {
  const wrap: Intent = { kind: "wrap", amount: 100n };
  const unwrap: Intent = { kind: "unwrap", amount: 100n };
  const wrapStep: PolicyStep = { to: WETH, decoded: { kind: "wrap", amount: 100n } };
  const unwrapStep: PolicyStep = { to: WETH, decoded: { kind: "unwrap", amount: 100n } };

  test("convert only between the native asset and the wrapped token", () => {
    expect(violations(input(wrap, [wrapStep], sim({ [NATIVE]: -100n, [WETH]: 100n })))).toEqual([]);
    expect(violations(input(unwrap, [unwrapStep], sim({ [WETH]: -100n, [NATIVE]: 100n })))).toEqual(
      [],
    );
    expect(violations(input(wrap, [unwrapStep], sim({})))).toEqual(["contractNotAllowed"]);
    expect(violations(input(wrap, [{ ...wrapStep, to: USDC }], sim({})))).toEqual([
      "contractNotAllowed",
    ]);
    expect(violations(input(unwrap, [unwrapStep], sim({ [WETH]: -101n })))).toEqual([
      "unexpectedOutflow",
    ]);
  });

  test("count nothing toward the caps, and need the wrapped token allowed", () => {
    const over = { outflowUsdTwap: null, spentLast24hUsd: 1e9 };
    expect(violations(input(wrap, [wrapStep], sim({ [NATIVE]: -100n }), over))).toEqual([]);
    const noWeth = {
      ...policy,
      allowedContracts: {
        mainnet: (policy.allowedContracts.mainnet ?? []).filter((c) => c !== WETH),
      },
    };
    expect(violations(input(wrap, [wrapStep], sim({}), { policy: noWeth }))).toEqual([
      "contractNotAllowed",
    ]);
  });
});
