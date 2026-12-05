import { describe, expect, test } from "bun:test";
import { type Address, NATIVE_TOKEN, type Policy } from "@epu-chain/shared";
import fc from "fast-check";
import {
  defaultContracts,
  defaultPolicy,
  isTightening,
  namedContracts,
  samePolicy,
  type TighteningOp,
  tighten,
} from "../src/order.ts";
import { mainnet, TOKENS } from "./fixtures.ts";

const CHAINS = ["mainnet", "mainnet-fork", "base"];
const CONTRACTS = defaultContracts(mainnet);

/** Overlapping entries, so subsets and renames both occur. */
const RECIPIENTS: Policy["recipients"] = [
  { address: "0x00000000000000000000000000000000000000b1", label: "Alice" },
  { address: "0x00000000000000000000000000000000000000B1", label: "Savings" },
  { address: "0x00000000000000000000000000000000000000b2", label: "Bob" },
] as Policy["recipients"];

const policyArb: fc.Arbitrary<Policy> = fc.record({
  version: fc.constant(1 as const),
  approvalMode: fc.constantFrom("ask" as const, "autopilot" as const),
  paused: fc.boolean(),
  allowedChains: fc.subarray(CHAINS),
  allowedTokens: fc.dictionary(fc.constantFrom(...CHAINS), fc.subarray(TOKENS), { maxKeys: 3 }),
  allowedContracts: fc.dictionary(fc.constantFrom(...CHAINS), fc.subarray(CONTRACTS), {
    maxKeys: 3,
  }),
  perTxCapUsd: fc.integer({ min: 0, max: 5_000 }),
  dailyCapUsd: fc.integer({ min: 0, max: 5_000 }),
  autopilotDepositDailyUsd: fc.integer({ min: 0, max: 5_000 }),
  maxSlippageBps: fc.integer({ min: 0, max: 10_000 }),
  autoLockMinutes: fc.option(fc.integer({ min: 1, max: 1_440 }), { nil: null }),
  recipients: fc.subarray(RECIPIENTS),
});

const opArb: fc.Arbitrary<TighteningOp> = fc.oneof(
  fc.constant({ op: "pause" as const }),
  fc.constant({ op: "askMode" as const }),
  fc.constantFrom(...CHAINS).map((profileId) => ({ op: "removeChain" as const, profileId })),
  fc
    .tuple(fc.constantFrom(...CHAINS), fc.constantFrom(...TOKENS))
    .map(([profileId, token]) => ({ op: "removeToken" as const, profileId, token })),
  fc
    .tuple(fc.constantFrom(...CHAINS), fc.constantFrom(...CONTRACTS))
    .map(([profileId, contract]) => ({ op: "removeContract" as const, profileId, contract })),
  fc
    .double({ min: -10, max: 10_000, noNaN: true })
    .map((usd) => ({ op: "lowerPerTxCap" as const, usd })),
  fc
    .double({ min: -10, max: 10_000, noNaN: true })
    .map((usd) => ({ op: "lowerDailyCap" as const, usd })),
  fc
    .double({ min: -10, max: 10_000, noNaN: true })
    .map((usd) => ({ op: "lowerDepositLimit" as const, usd })),
  fc.integer({ min: -5, max: 20_000 }).map((bps) => ({ op: "lowerSlippage" as const, bps })),
  fc
    .integer({ min: -5, max: 5_000 })
    .map((minutes) => ({ op: "shortenAutoLock" as const, minutes })),
);

/** The same Policy written differently: lists reordered, addresses lowercased. */
const restated = (p: Policy): Policy => ({
  ...p,
  allowedChains: [...p.allowedChains].reverse(),
  allowedTokens: Object.fromEntries(
    Object.entries(p.allowedTokens).map(([k, v]) => [
      k,
      [...v].reverse().map((a) => a.toLowerCase() as Address),
    ]),
  ),
});

describe("Property 6: tightening order", () => {
  test("reflexive", () => {
    fc.assert(fc.property(policyArb, (p) => expect(isTightening(p, p)).toBe(true)));
  });

  test("ignores list order and address case", () => {
    fc.assert(
      fc.property(policyArb, (p) => {
        expect(isTightening(p, restated(p))).toBe(true);
        expect(isTightening(restated(p), p)).toBe(true);
        expect(samePolicy(p, restated(p))).toBe(true);
      }),
    );
  });

  test("transitive", () => {
    const chain = fc
      .tuple(policyArb, fc.array(opArb, { maxLength: 6 }), fc.array(opArb, { maxLength: 6 }))
      .map(([p, a, b]) => {
        const q = a.reduce(tighten, p);
        return [p, q, b.reduce(tighten, q)] as const;
      });
    fc.assert(
      fc.property(chain, ([p, q, r]) => {
        expect(isTightening(p, q) && isTightening(q, r)).toBe(true);
        expect(isTightening(p, r)).toBe(true);
      }),
    );
    fc.assert(
      fc.property(policyArb, policyArb, policyArb, (p, q, r) => {
        if (isTightening(p, q) && isTightening(q, r)) expect(isTightening(p, r)).toBe(true);
      }),
      { numRuns: 2_000 },
    );
  });

  test("antisymmetric up to equality", () => {
    fc.assert(
      fc.property(policyArb, policyArb, (p, q) => {
        if (isTightening(p, q) && isTightening(q, p)) expect(samePolicy(p, q)).toBe(true);
      }),
      { numRuns: 2_000 },
    );
    fc.assert(
      fc.property(policyArb, fc.array(opArb, { minLength: 1, maxLength: 6 }), (p, ops) => {
        const q = ops.reduce(tighten, p);
        if (isTightening(q, p)) expect(samePolicy(p, q)).toBe(true);
      }),
    );
  });
});

describe("Property 5: agents can only tighten", () => {
  test("every sequence of tightening operations stays at or below the start", () => {
    fc.assert(
      fc.property(policyArb, fc.array(opArb, { maxLength: 20 }), (p0, ops) => {
        let p = p0;
        for (const op of ops) {
          const next = tighten(p, op);
          expect(isTightening(p, next)).toBe(true);
          p = next;
        }
        expect(isTightening(p0, p)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  test("a loosening value leaves the field unchanged", () => {
    const p = defaultPolicy([mainnet]);
    expect(tighten(p, { op: "lowerPerTxCap", usd: p.perTxCapUsd + 1 })).toEqual(p);
    expect(tighten(p, { op: "lowerSlippage", bps: p.maxSlippageBps + 1 })).toEqual(p);
    expect(tighten(p, { op: "shortenAutoLock", minutes: 0 })).toEqual(p);
    expect(tighten(p, { op: "lowerDailyCap", usd: Number.NaN })).toEqual(p);
  });
});

describe("loosening changes", () => {
  const base: Policy = {
    ...defaultPolicy([mainnet]),
    paused: true,
    allowedTokens: { mainnet: [NATIVE_TOKEN as Address] },
  };
  const loosenings: Record<string, Policy> = {
    autopilot: { ...base, approvalMode: "autopilot" },
    resume: { ...base, paused: false },
    "add a chain": { ...base, allowedChains: [...base.allowedChains, "base"] },
    "add a token": {
      ...base,
      allowedTokens: { mainnet: [NATIVE_TOKEN as Address, mainnet.wrappedNative] },
    },
    "add tokens on a new chain": {
      ...base,
      allowedTokens: { ...base.allowedTokens, base: [NATIVE_TOKEN as Address] },
    },
    "add a contract": {
      ...base,
      allowedContracts: {
        mainnet: [...(base.allowedContracts.mainnet ?? []), mainnet.referenceStable],
      },
    },
    "raise the per-transaction cap": { ...base, perTxCapUsd: base.perTxCapUsd + 0.01 },
    "raise the daily cap": { ...base, dailyCapUsd: base.dailyCapUsd + 1 },
    "raise the Autopilot deposit limit": {
      ...base,
      autopilotDepositDailyUsd: base.autopilotDepositDailyUsd + 1,
    },
    "raise slippage": { ...base, maxSlippageBps: base.maxSlippageBps + 1 },
    "lengthen auto-lock": { ...base, autoLockMinutes: 31 },
    "turn off auto-lock": { ...base, autoLockMinutes: null },
    "save a recipient": { ...base, recipients: RECIPIENTS.slice(0, 1) },
  };
  for (const [name, next] of Object.entries(loosenings)) {
    test(`${name} needs the password`, () => {
      expect(isTightening(base, next)).toBe(false);
      expect(isTightening(next, base)).toBe(true);
    });
  }

  test("renaming a saved recipient needs the password; removing one does not", () => {
    const saved = { ...base, recipients: RECIPIENTS.slice(0, 1) };
    const renamed = { ...base, recipients: RECIPIENTS.slice(1, 2) };
    expect(isTightening(saved, renamed)).toBe(false);
    expect(isTightening(saved, base)).toBe(true);
    expect(samePolicy(saved, renamed)).toBe(false);
    const recased = {
      ...base,
      recipients: [{ ...RECIPIENTS[0], address: RECIPIENTS[1]?.address }],
    } as Policy;
    expect(samePolicy(saved, recased)).toBe(true);
  });

  test("an empty token list on a new chain is not loosening", () => {
    expect(
      isTightening(base, { ...base, allowedTokens: { ...base.allowedTokens, base: [] } }),
    ).toBe(true);
  });
});

describe("defaultPolicy", () => {
  test("starts in Ask mode with the profile's router, Permit2, wrapped native and position managers allowed", () => {
    const p = defaultPolicy([mainnet]);
    expect(p.approvalMode).toBe("ask");
    expect(p.paused).toBe(false);
    expect(p.allowedChains).toEqual(["mainnet"]);
    expect(p.allowedContracts.mainnet).toEqual([
      mainnet.uniswap.universalRouter.address,
      mainnet.uniswap.permit2,
      mainnet.wrappedNative,
      mainnet.uniswap.v3PositionManager,
      mainnet.uniswap.v4PositionManager as `0x${string}`,
    ]);
    expect(p.allowedTokens.mainnet).toContain(NATIVE_TOKEN);
  });
});

describe("namedContracts", () => {
  test("names every contract a fresh Policy allows, in the same order", () => {
    const named = namedContracts(mainnet);
    expect(named.map((c) => c.address)).toEqual(defaultContracts(mainnet));
    expect(named.find((c) => c.address === mainnet.uniswap.v4PositionManager)?.name).toBe(
      "Uniswap v4 PositionManager",
    );
    expect(named.find((c) => c.address === mainnet.uniswap.permit2)?.name).toBe("Permit2");
  });
});
