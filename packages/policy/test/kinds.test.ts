import { describe, expect, test } from "bun:test";
import { type Address, NATIVE_TOKEN, type Policy, type SimResult } from "@epu-chain/shared";
import fc from "fast-check";
import {
  autopilotMayApprove,
  evaluate,
  type Intent,
  minimumOut,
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
const PASS = {
  ok: true,
  violations: [],
  additions: { chains: [], contracts: [], tokens: [], recipients: [] },
};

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
    stepDeltas: [],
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
    outflowUsd: 10,
    spentLast24hUsd: 0,
    depositUsd: 10,
    depositedLast24hUsd: 0,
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
    expect(evaluate(ok)).toEqual(PASS);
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
        expect(r.additions.recipients).toEqual([stranger]);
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
      "unexpectedCall",
    ]);
    expect(violations(input(intent, [step, step], sim({ [USDC]: -amount })))).toEqual([
      "unexpectedCall",
    ]);
    const asNative = input({ ...intent, token: NATIVE }, [step], sim({}));
    expect(violations(asNative)).toEqual(["unexpectedCall"]);
  });

  test("the token must be allowed and the value within the caps", () => {
    const noUsdc = {
      ...policy,
      allowedTokens: { mainnet: (policy.allowedTokens.mainnet ?? []).filter((t) => t !== USDC) },
    };
    expect(violations({ ...ok, policy: noUsdc })).toEqual(["tokenNotAllowed"]);
    expect(violations({ ...ok, outflowUsd: policy.perTxCapUsd + 1 })).toEqual(["perTxCapExceeded"]);
    expect(violations({ ...ok, spentLast24hUsd: policy.dailyCapUsd })).toEqual([
      "dailyCapExceeded",
    ]);
    expect(violations({ ...ok, outflowUsd: null })).toEqual(["valuationUnavailable"]);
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
    expect(violations(input(intent, [step], nftOut, { outflowUsd: null }))).toEqual([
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
    expect(violations(input(intent, [moreValue], sim({})))).toContain("unexpectedCall");
    const elsewhere = { ...step, to: USDC };
    expect(violations(input(intent, [elsewhere], sim({})))).toContain("unexpectedCall");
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
    const i = input(intent, [step], sim({}), { outflowUsd: null, spentLast24hUsd: 1e9 });
    expect(evaluate(i)).toEqual(PASS);
  });

  test("a Permit2 revoke passes", () => {
    const p2: Intent = { ...intent, via: "permit2" };
    const s: PolicyStep = {
      to: PERMIT2,
      decoded: { kind: "permit2Approve", token: USDC, spender, amount: 0n, expiration: 0 },
    };
    expect(violations(input(p2, [s], sim({})))).toEqual([]);
    expect(violations(input(p2, [{ ...s, to: USDC }], sim({})))).toEqual(["unexpectedCall"]);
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
    expect(violations(input(wrap, [unwrapStep], sim({})))).toEqual(["unexpectedCall"]);
    expect(violations(input(wrap, [{ ...wrapStep, to: USDC }], sim({})))).toEqual([
      "unexpectedCall",
    ]);
    expect(violations(input(unwrap, [unwrapStep], sim({ [WETH]: -101n })))).toEqual([
      "unexpectedOutflow",
    ]);
  });

  test("count nothing toward the caps, and need the wrapped token allowed", () => {
    const over = { outflowUsd: null, spentLast24hUsd: 1e9 };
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

describe("liquidity", () => {
  const V3 = mainnet.uniswap.v3PositionManager;
  const V4 = mainnet.uniswap.v4PositionManager as Address;
  const STRANGER = "0x00000000000000000000000000000000000000e5" as Address;
  type Step = Extract<PolicyStep["decoded"], { kind: "liquidity" }>;
  const call = (over: Partial<Step> = {}): PolicyStep => {
    const d: Step = {
      kind: "liquidity",
      manager: V3,
      version: "v3",
      op: "open",
      tokenId: null,
      token0: USDC,
      token1: WETH,
      hooks: null,
      liquidity: null,
      recipients: [ACCOUNT],
      value: 0n,
      ...over,
    };
    return { to: d.manager, decoded: d };
  };
  const open: Intent = {
    kind: "liquidity",
    op: "open",
    version: "v3",
    manager: V3,
    tokenId: null,
    token0: USDC,
    token1: WETH,
    amount0Max: 3_000_000n,
    amount1Max: 10n ** 18n,
  };
  const approve = (token: Address, spender: Address): PolicyStep => ({
    to: token,
    decoded: { kind: "erc20Approve", token, spender, amount: 3_000_000n },
  });
  const spends = sim({ [USDC]: -2_000_000n, [WETH]: -(10n ** 18n) });
  const ok = input(open, [approve(USDC, V3), call()], spends, { outflowUsd: 0 });

  test("opening a v3 position with approvals to the position manager passes on Autopilot", () => {
    expect(evaluate(ok)).toEqual(PASS);
    expect(autopilotMayApprove(policy, evaluate(ok))).toBe(true);
  });

  test("counts nothing toward the caps, however large", () => {
    expect(violations({ ...ok, outflowUsd: 1e9, spentLast24hUsd: 1e9 })).toEqual([]);
  });

  test("Autopilot deposits up to its daily limit; past it, or unvalued, the owner decides", () => {
    const limit = policy.autopilotDepositDailyUsd;
    expect(violations({ ...ok, depositUsd: limit - 400, depositedLast24hUsd: 400 })).toEqual([]);
    const over = evaluate({ ...ok, depositUsd: limit - 400, depositedLast24hUsd: 400.01 });
    expect(over.violations).toEqual(["depositLimitExceeded"]);
    expect(autopilotMayApprove({ ...policy, approvalMode: "autopilot" }, over)).toBe(false);
    expect(ownerMayApprove(over)).toBe(true);
    for (const depositUsd of [null, undefined, Number.NaN, -1])
      expect(violations({ ...ok, depositUsd })).toEqual(["valuationUnavailable"]);
    // Withdrawals and collections are never limited.
    const remove: Intent = { ...open, op: "remove", tokenId: 7n, amount0Max: 0n, amount1Max: 0n };
    const step = call({ op: "remove", tokenId: 7n, liquidity: 5n });
    expect(
      violations(
        input(remove, [step], sim({ [USDC]: 1n }), {
          positionOwner: ACCOUNT,
          depositUsd: null,
          depositedLast24hUsd: 1e9,
        }),
      ),
    ).toEqual([]);
  });

  test("a deposit may take each token only up to its maximum; a withdrawal takes nothing", () => {
    const over = sim({ [USDC]: -3_000_001n, [WETH]: -(10n ** 18n) });
    expect(violations(input(open, [approve(USDC, V3), call()], over))).toContain(
      "unexpectedOutflow",
    );
    const DAI = mainnet.tokens.find((t) => t.symbol === "DAI")?.address as Address;
    const other = sim({ [USDC]: -1n, [DAI]: -1n });
    expect(violations(input(open, [approve(USDC, V3), call()], other))).toContain(
      "unexpectedOutflow",
    );
    const remove: Intent = { ...open, op: "remove", tokenId: 7n, amount0Max: 0n, amount1Max: 0n };
    const step = call({ op: "remove", tokenId: 7n, liquidity: 5n });
    expect(
      violations(input(remove, [step], sim({ [USDC]: 5n }), { positionOwner: ACCOUNT })),
    ).toEqual([]);
    expect(
      violations(input(remove, [step], sim({ [WETH]: -1n }), { positionOwner: ACCOUNT })),
    ).toContain("unexpectedOutflow");
  });

  test("paying anyone but the account cannot be approved, even by the owner", () => {
    for (const recipients of [[STRANGER], [ACCOUNT, STRANGER], [mainnet.uniswap.permit2]]) {
      const r = evaluate(input(open, [call({ recipients })], spends));
      expect(r.violations).toContain("unexpectedRecipient");
      expect(ownerMayApprove(r)).toBe(false);
    }
  });

  test("taking more than the maximum, or another token, is refused", () => {
    const more = sim({ [USDC]: -3_000_001n, [WETH]: -1n });
    expect(violations(input(open, [call()], more))).toContain("unexpectedOutflow");
    const other = sim({ [USDC]: -1n, [NATIVE]: -1n });
    expect(violations(input(open, [call()], other))).toContain("unexpectedOutflow");
    const nft = sim({}, { nftTransfers: [{ contract: V3, tokenId: 1n, direction: "out" }] });
    expect(violations(input(open, [call()], nft))).toContain("unexpectedOutflow");
  });

  test("removing and collecting take nothing, and approve nothing", () => {
    const remove: Intent = { ...open, op: "remove", tokenId: 7n, amount0Max: 0n, amount1Max: 0n };
    const step = call({ op: "remove", tokenId: 7n, token0: null, token1: null });
    const paid = sim({ [USDC]: 5n, [WETH]: 5n });
    expect(violations(input(remove, [step], paid, { positionOwner: ACCOUNT }))).toEqual([]);
    expect(
      violations(input(remove, [step], sim({ [USDC]: -1n }), { positionOwner: ACCOUNT })),
    ).toContain("unexpectedOutflow");
    expect(
      violations(input(remove, [approve(USDC, V3), step], paid, { positionOwner: ACCOUNT })),
    ).toContain("unexpectedSpender");
  });

  test("a position the account does not own is never changed", () => {
    const add: Intent = { ...open, op: "add", tokenId: 7n };
    const step = call({ op: "add", tokenId: 7n, token0: null, token1: null, recipients: [] });
    expect(violations(input(add, [step], spends, { positionOwner: ACCOUNT }))).toEqual([]);
    for (const positionOwner of [STRANGER, null, undefined]) {
      expect(violations(input(add, [step], spends, { positionOwner }))).toContain(
        "unexpectedRecipient",
      );
    }
    // The call must change the position the action names.
    expect(
      violations(
        input(add, [call({ op: "add", tokenId: 8n, recipients: [] })], spends, {
          positionOwner: ACCOUNT,
        }),
      ),
    ).toContain("unexpectedCall");
  });

  test("v4 takes tokens through Permit2, and never touches a pool with hooks", () => {
    const v4: Intent = { ...open, version: "v4", manager: V4, token0: NATIVE, token1: USDC };
    const permit: PolicyStep = {
      to: PERMIT2,
      decoded: {
        kind: "permit2Approve",
        token: USDC,
        spender: V4,
        amount: 3_000_000n,
        expiration: 9,
      },
    };
    const step = call({ manager: V4, version: "v4", token0: NATIVE, token1: USDC, hooks: NATIVE });
    const s = sim({ [NATIVE]: -1n, [USDC]: -1n });
    expect(violations(input(v4, [approve(USDC, PERMIT2), permit, step], s))).toEqual([]);
    // An ERC-20 approval of the PositionManager itself is not how v4 is paid.
    expect(violations(input(v4, [approve(USDC, V4), step], s))).toContain("unexpectedSpender");
    const hooked = call({ ...step.decoded, hooks: STRANGER } as Partial<Step>);
    expect(violations(input(v4, [hooked], s))).toContain("unexpectedCall");
  });

  test("approvals and the ETH a call sends are bounded by the deposit's maximums", () => {
    const erc20 = (amount: bigint): PolicyStep => ({
      to: USDC,
      decoded: { kind: "erc20Approve", token: USDC, spender: V3, amount },
    });
    // v3: the position manager may be approved for the deposit, after a reset to zero.
    expect(violations(input(open, [erc20(0n), erc20(3_000_000n), call()], spends))).toEqual([]);
    expect(violations(input(open, [erc20(3_000_001n), call()], spends))).toContain(
      "unexpectedCall",
    );
    // v4: the Permit2 allowance and the ETH sent are bounded by each side's maximum.
    const v4: Intent = {
      ...open,
      version: "v4",
      manager: V4,
      token0: NATIVE,
      token1: USDC,
      amount0Max: 10n ** 18n,
      amount1Max: 3_000_000n,
    };
    const permit = (amount: bigint): PolicyStep => ({
      to: PERMIT2,
      decoded: { kind: "permit2Approve", token: USDC, spender: V4, amount, expiration: 9 },
    });
    const mint = (value: bigint) =>
      call({ manager: V4, version: "v4", token0: NATIVE, token1: USDC, value });
    const s = sim({ [NATIVE]: -1n, [USDC]: -1n });
    expect(violations(input(v4, [permit(3_000_000n), mint(10n ** 18n)], s))).toEqual([]);
    expect(violations(input(v4, [permit(3_000_001n), mint(0n)], s))).toContain("unexpectedCall");
    expect(violations(input(v4, [permit(1n), mint(10n ** 18n + 1n)], s))).toContain(
      "unexpectedCall",
    );
    // A withdrawal sends no ETH.
    const remove: Intent = { ...open, op: "remove", tokenId: 7n, amount0Max: 0n, amount1Max: 0n };
    const paying = call({ op: "remove", tokenId: 7n, liquidity: 5n, value: 1n });
    expect(violations(input(remove, [paying], sim({}), { positionOwner: ACCOUNT }))).toContain(
      "unexpectedCall",
    );
  });

  test("only the profile's position manager, allowed, in one call", () => {
    const other: Intent = { ...open, manager: STRANGER };
    expect(violations(input(other, [call({ manager: STRANGER })], spends))).toContain(
      "unexpectedCall",
    );
    expect(violations(input(open, [call(), call()], spends))).toContain("unexpectedCall");
    expect(violations(input(open, [approve(USDC, V3)], spends))).toContain("unexpectedCall");
    const send: PolicyStep = {
      to: USDC,
      decoded: { kind: "erc20Transfer", token: USDC, to: ACCOUNT, amount: 1n },
    };
    expect(violations(input(open, [send, call()], spends))).toContain("unexpectedCall");
    const removed: Policy = {
      ...policy,
      allowedContracts: {
        mainnet: (policy.allowedContracts.mainnet ?? []).filter((c) => c !== V3),
      },
    };
    expect(violations(input(open, [call()], spends, { policy: removed }))).toEqual([
      "contractNotAllowed",
    ]);
    // The owner's own setting: the owner may approve it once, or allow the manager.
    const r = evaluate(input(open, [call()], spends, { policy: removed }));
    expect(r.additions.contracts).toEqual([V3]);
    expect(ownerMayApprove(r)).toBe(true);
  });

  test("both tokens must be allowed, or the owner decides", () => {
    const pepe = "0x6982508145454Ce325dDbE47a25d4ec3d2311933" as Address;
    const r = evaluate(input({ ...open, token1: pepe }, [call({ token1: pepe })], sim({})));
    expect(r.violations).toEqual(["tokenNotAllowed"]);
    expect(ownerMayApprove(r)).toBe(true);
    expect(autopilotMayApprove(policy, r)).toBe(false);
  });
});

describe("rebalance", () => {
  const V3 = mainnet.uniswap.v3PositionManager;
  const ROUTER = mainnet.uniswap.universalRouter.address;
  const STRANGER = "0x00000000000000000000000000000000000000e5" as Address;
  const DAI = mainnet.tokens.find((t) => t.symbol === "DAI")?.address as Address;
  type Step = Extract<PolicyStep["decoded"], { kind: "liquidity" }>;
  const call = (over: Partial<Step> = {}): PolicyStep => {
    const d: Step = {
      kind: "liquidity",
      manager: V3,
      version: "v3",
      op: "open",
      tokenId: null,
      token0: USDC,
      token1: WETH,
      hooks: null,
      liquidity: null,
      recipients: [ACCOUNT],
      value: 0n,
      ...over,
    };
    return { to: d.manager, decoded: d };
  };
  const swap = {
    tokenIn: WETH,
    tokenOut: USDC,
    amountIn: 2n * 10n ** 17n,
    quotedOut: 600_000_000n,
  };
  const intent: Intent = {
    kind: "liquidity",
    op: "rebalance",
    version: "v3",
    manager: V3,
    tokenId: 7n,
    token0: USDC,
    token1: WETH,
    amount0Max: 1_500_000_000n,
    amount1Max: 5n * 10n ** 17n,
    swap,
  };
  const erc20 = (token: Address, spender: Address, amount: bigint): PolicyStep => ({
    to: token,
    decoded: { kind: "erc20Approve", token, spender, amount },
  });
  const permit = (token: Address, spender: Address, amount: bigint): PolicyStep => ({
    to: PERMIT2,
    decoded: { kind: "permit2Approve", token, spender, amount, expiration: 0 },
  });
  const execute = (value = 0n, router = ROUTER): PolicyStep => ({
    to: router,
    decoded: { kind: "routerExecute", router, commands: "0x00", deadline: 1n, value },
  });
  const remove = call({ op: "remove", tokenId: 7n, liquidity: 5n });
  const steps = [
    remove,
    erc20(WETH, PERMIT2, 2n ** 256n - 1n),
    permit(WETH, ROUTER, swap.amountIn),
    execute(),
    erc20(USDC, V3, intent.amount0Max),
    erc20(WETH, V3, intent.amount1Max),
    call(),
  ];
  // Withdraw 900 USDC + 0.7 WETH, swap 0.2 WETH for 600 USDC, deposit 1,500 USDC + 0.5 WETH.
  const perStep = (swapped: Record<string, bigint>) => [
    { [USDC]: 900_000_000n, [WETH]: 7n * 10n ** 17n },
    {},
    {},
    swapped,
    {},
    {},
    { [USDC]: -1_500_000_000n, [WETH]: -5n * 10n ** 17n },
  ];
  const run = (
    over: {
      intent?: Intent;
      steps?: PolicyStep[];
      deltas?: Record<string, bigint>;
      swapped?: Record<string, bigint>;
    } & Partial<PolicyInput> = {},
  ) => {
    const { intent: it, steps: st, deltas, swapped, ...rest } = over;
    return input(
      it ?? intent,
      st ?? steps,
      sim(deltas ?? { [USDC]: 0n, [WETH]: 0n }, {
        stepDeltas: perStep(swapped ?? { [WETH]: -swap.amountIn, [USDC]: swap.quotedOut }),
      }),
      { positionOwner: ACCOUNT, outflowUsd: 0, ...rest },
    );
  };

  test("remove, swap and open in the same pool, paying only the account, pass on Autopilot", () => {
    expect(evaluate(run())).toEqual(PASS);
    expect(autopilotMayApprove(policy, evaluate(run()))).toBe(true);
    // Without a swap, too, when the withdrawal is already in the new range's ratio.
    const plain = { ...intent, swap: null };
    expect(violations(run({ intent: plain, steps: [remove, call()], swapped: {} }))).toEqual([]);
  });

  test("counts nothing toward the caps; the new deposit counts toward the deposit limit", () => {
    expect(violations(run({ outflowUsd: 1e9, spentLast24hUsd: 1e9 }))).toEqual([]);
    const limit = policy.autopilotDepositDailyUsd;
    expect(violations(run({ depositUsd: 1, depositedLast24hUsd: limit }))).toEqual([
      "depositLimitExceeded",
    ]);
    expect(violations(run({ depositUsd: null }))).toEqual(["valuationUnavailable"]);
  });

  test("the swap must pay the account at least its minimum, from no more than its input", () => {
    const floor = minimumOut(swap.quotedOut, policy.maxSlippageBps);
    expect(violations(run({ swapped: { [WETH]: -swap.amountIn, [USDC]: floor } }))).toEqual([]);
    expect(violations(run({ swapped: { [WETH]: -swap.amountIn, [USDC]: floor - 1n } }))).toEqual([
      "outputBelowMinimum",
    ]);
    // Paid to someone else: the account's step shows only the input leaving.
    expect(violations(run({ swapped: { [WETH]: -swap.amountIn } }))).toContain(
      "outputBelowMinimum",
    );
    expect(
      violations(run({ swapped: { [WETH]: -swap.amountIn - 1n, [USDC]: swap.quotedOut } })),
    ).toEqual(["unexpectedOutflow"]);
    expect(
      violations(run({ swapped: { [WETH]: -swap.amountIn, [USDC]: swap.quotedOut, [DAI]: -1n } })),
    ).toEqual(["unexpectedOutflow"]);
  });

  test("the new position may take each token only up to its maximum, and nothing else", () => {
    // The price moved between the steps: a little of the deposit came from the account.
    expect(violations(run({ deltas: { [USDC]: 5n, [WETH]: -1n } }))).toEqual([]);
    expect(violations(run({ deltas: { [USDC]: -intent.amount0Max } }))).toEqual([]);
    expect(violations(run({ deltas: { [USDC]: -intent.amount0Max - 1n } }))).toEqual([
      "unexpectedOutflow",
    ]);
    expect(violations(run({ deltas: { [DAI]: -1n } }))).toEqual(["unexpectedOutflow"]);
  });

  test("the steps must be the removal first, the new position last, and the swap between", () => {
    const shapes: PolicyStep[][] = [
      [call(), ...steps.slice(1, -1), remove],
      [remove, ...steps.slice(1, 3), ...steps.slice(4)],
      [...steps.slice(0, 4), execute(), ...steps.slice(4)],
      [remove, ...steps.slice(1, -1)],
      [...steps.slice(0, 3), execute(0n, STRANGER), ...steps.slice(4)],
      [call({ op: "remove", tokenId: 8n, liquidity: 5n }), ...steps.slice(1)],
      [...steps.slice(0, -1), call({ op: "add", tokenId: 7n })],
      [
        ...steps.slice(0, -1),
        { to: USDC, decoded: { kind: "erc20Transfer", token: USDC, to: ACCOUNT, amount: 1n } },
        call(),
      ],
    ];
    for (const st of shapes) expect(violations(run({ steps: st }))).toContain("unexpectedCall");
    // A swap the intent does not declare, or one outside the pair.
    expect(violations(run({ intent: { ...intent, swap: null } }))).toContain("unexpectedCall");
    const outside = { ...intent, swap: { ...swap, tokenOut: DAI } };
    expect(violations(run({ intent: outside }))).toContain("unexpectedCall");
    // ETH sent with a swap whose input is not ETH.
    const paying = [...steps.slice(0, 3), execute(1n), ...steps.slice(4)];
    expect(violations(run({ steps: paying }))).toContain("unexpectedCall");
  });

  test("everything is paid to the account, from a position it owns", () => {
    const elsewhere = [...steps.slice(0, -1), call({ recipients: [STRANGER] })];
    expect(violations(run({ steps: elsewhere }))).toEqual(["unexpectedRecipient"]);
    const away = [call({ op: "remove", tokenId: 7n, recipients: [STRANGER] }), ...steps.slice(1)];
    expect(violations(run({ steps: away }))).toEqual(["unexpectedRecipient"]);
    expect(violations(run({ positionOwner: STRANGER }))).toEqual(["unexpectedRecipient"]);
    expect(violations(run({ positionOwner: null }))).toEqual(["unexpectedRecipient"]);
  });

  test("approvals go only to the router for the swap's input and the manager for the deposit", () => {
    const swapped = (step: PolicyStep, at: number) => [
      ...steps.slice(0, at),
      step,
      ...steps.slice(at + 1),
    ];
    expect(
      violations(run({ steps: swapped(permit(WETH, ROUTER, swap.amountIn + 1n), 2) })),
    ).toEqual(["unexpectedCall"]);
    expect(violations(run({ steps: swapped(permit(USDC, ROUTER, 1n), 2) }))).toContain(
      "unexpectedSpender",
    );
    expect(violations(run({ steps: swapped(permit(WETH, STRANGER, 1n), 2) }))).toContain(
      "unexpectedSpender",
    );
    expect(violations(run({ steps: swapped(erc20(USDC, STRANGER, 1n), 4) }))).toContain(
      "unexpectedSpender",
    );
    expect(violations(run({ steps: swapped(erc20(USDC, V3, intent.amount0Max + 1n), 4) }))).toEqual(
      ["unexpectedCall"],
    );
    // USDC is not the swap's input, so it has no business with Permit2 on a v3 rebalance.
    expect(violations(run({ steps: swapped(erc20(USDC, PERMIT2, 1n), 4) }))).toContain(
      "unexpectedSpender",
    );
    expect(violations(run({ steps: swapped(erc20(DAI, V3, 1n), 4) }))).toContain("unexpectedCall");
  });
});
