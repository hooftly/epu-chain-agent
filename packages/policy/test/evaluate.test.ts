import { describe, expect, test } from "bun:test";
import { SAFETY_VIOLATIONS, type Violation } from "@epu-chain/shared";
import fc from "fast-check";
import { autopilotMayApprove, evaluate, minimumOut, ownerMayApprove } from "../src/evaluate.ts";
import { ROUTER, type Scenario, strangerArb, toInput, validScenario } from "./fixtures.ts";

const RUNS = { numRuns: 300 };

describe("evaluate", () => {
  test("valid scenarios pass every check", () => {
    fc.assert(
      fc.property(validScenario, (s) => {
        expect(evaluate(toInput(s))).toEqual({
          ok: true,
          violations: [],
          additions: { chains: [], contracts: [], tokens: [], recipients: [] },
        });
      }),
      RUNS,
    );
  });

  /**
   * Each mutation makes exactly one condition true on an otherwise valid scenario. Together with
   * the test above, this shows each violation fires exactly when its condition holds.
   */
  /** Every violation a swap can have; the others belong to sends, calls and deposits. */
  const mutations: Record<
    Exclude<
      Violation,
      "unexpectedRecipient" | "recipientNotSaved" | "ownerApprovalOnly" | "depositLimitExceeded"
    >,
    fc.Arbitrary<(s: Scenario) => Scenario | null>
  > = {
    chainNotAllowed: fc.constant((s) => ({ ...s, policy: { ...s.policy, allowedChains: [] } })),
    contractNotAllowed: fc.constant((s) => ({
      ...s,
      policy: {
        ...s.policy,
        allowedContracts: {
          mainnet: (s.policy.allowedContracts.mainnet ?? []).filter((c) => c !== ROUTER),
        },
      },
    })),
    unexpectedCall: strangerArb.map((to) => (s) => ({
      ...s,
      steps: s.steps.map((st) => (st.decoded.kind === "routerExecute" ? { ...st, to } : st)),
    })),
    tokenNotAllowed: fc.constant((s) => ({
      ...s,
      policy: {
        ...s.policy,
        allowedTokens: {
          mainnet: (s.policy.allowedTokens.mainnet ?? []).filter((t) => t !== s.tokenOut),
        },
      },
    })),
    unexpectedSpender: strangerArb.map((spender) => (s) => {
      const i = s.steps.findIndex((st) => st.decoded.kind === "erc20Approve");
      if (i < 0) return null;
      const steps = [...s.steps];
      const st = steps[i] as (typeof steps)[number];
      steps[i] = { ...st, decoded: { ...st.decoded, spender } as typeof st.decoded };
      return { ...s, steps };
    }),
    simulationFailed: fc.constant((s) => ({ ...s, simOk: false })),
    unexpectedOutflow: fc
      .tuple(strangerArb, fc.bigInt({ min: 1n, max: 10n ** 20n }))
      .map(([token, amount]) => (s) => ({
        ...s,
        extraDeltas: { ...s.extraDeltas, [token]: -amount },
      })),
    outputBelowMinimum: fc.bigInt({ min: 1n, max: 10n ** 20n }).map((short) => (s) => {
      const min = minimumOut(s.quotedOut, s.slippageBps);
      return min > 0n ? { ...s, outDelta: short >= min ? 0n : min - short } : null;
    }),
    perTxCapExceeded: fc.integer({ min: 1, max: 10_000 }).map((over) => (s) => {
      const outflowCents = s.perTxCents + over;
      const dailyCents = s.spentCents + outflowCents;
      return {
        ...s,
        outflowCents,
        dailyCents,
        policy: { ...s.policy, dailyCapUsd: dailyCents / 100 },
      };
    }),
    dailyCapExceeded: fc.integer({ min: 1, max: 10_000 }).map((over) => (s) => {
      const outflow = s.outflowCents ?? 0;
      return { ...s, spentCents: s.dailyCents - outflow + over };
    }),
    valuationUnavailable: fc.constant((s) => ({ ...s, outflowCents: null })),
    expired: fc
      .oneof(fc.constant(0), fc.integer({ min: 0, max: 10_000_000 }))
      .map((late) => (s) => ({ ...s, now: s.expiresAt + late })),
    foreignApproval: strangerArb.map((spender) => (s) => ({
      ...s,
      foreignApprovals: [{ token: s.tokenIn, spender }],
    })),
  };

  for (const [violation, mutation] of Object.entries(mutations) as [
    keyof typeof mutations,
    (typeof mutations)[keyof typeof mutations],
  ][]) {
    test(`${violation} fires alone when only its condition holds`, () => {
      fc.assert(
        fc.property(validScenario, mutation, (s, mutate) => {
          const mutated = mutate(s);
          fc.pre(mutated !== null);
          expect(evaluate(toInput(mutated as Scenario)).violations).toEqual([violation]);
        }),
        RUNS,
      );
    });
  }

  test("approvals must be for the input token and to the expected spender", () => {
    fc.assert(
      fc.property(validScenario, strangerArb, (s, other) => {
        fc.pre(s.steps.length === 3);
        const [erc20, permit, execute] = s.steps as [
          Scenario["steps"][0],
          Scenario["steps"][0],
          Scenario["steps"][0],
        ];
        const wrongPermitSpender = {
          ...s,
          steps: [
            erc20,
            { ...permit, decoded: { ...permit.decoded, spender: other } as typeof permit.decoded },
            execute,
          ],
        };
        expect(evaluate(toInput(wrongPermitSpender)).violations).toEqual(["unexpectedSpender"]);
        const wrongToken = {
          ...s,
          steps: [
            erc20,
            { ...permit, decoded: { ...permit.decoded, token: other } as typeof permit.decoded },
            execute,
          ],
        };
        expect(evaluate(toInput(wrongToken)).violations).toContain("unexpectedSpender");
      }),
      RUNS,
    );
  });

  test("a decoded step must target the contract its kind belongs to", () => {
    fc.assert(
      fc.property(validScenario, (s) => {
        const wrapAtRouter = {
          ...s,
          steps: [{ to: ROUTER, decoded: { kind: "wrap" as const, amount: 1n } }],
        };
        expect(evaluate(toInput(wrapAtRouter)).violations).toContain("unexpectedCall");
      }),
      { numRuns: 20 },
    );
  });

  test("Property 7: a passing action pays the account at least the minimum and takes only tokenIn", () => {
    const perturbed = fc
      .tuple(
        validScenario,
        fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }),
        fc.dictionary(
          fc.constantFrom("tokenIn", "tokenOut", "other"),
          fc.bigInt({ min: -(10n ** 20n), max: 10n ** 20n }),
        ),
        strangerArb,
      )
      .map(([s, outShift, changes, other]) => {
        const extraDeltas = { ...s.extraDeltas };
        if (changes.other !== undefined) extraDeltas[other] = changes.other;
        return {
          ...s,
          outDelta: s.outDelta + outShift,
          amountIn: changes.tokenIn !== undefined ? -changes.tokenIn : s.amountIn,
          extraDeltas,
        };
      });
    fc.assert(
      fc.property(perturbed, (s) => {
        const input = toInput(s);
        if (!evaluate(input).ok) return;
        const out = Object.entries(input.sim.deltas).find(
          ([k]) => k.toLowerCase() === s.tokenOut.toLowerCase(),
        );
        expect((out?.[1] ?? 0n) >= minimumOut(s.quotedOut, s.slippageBps)).toBe(true);
        for (const [token, delta] of Object.entries(input.sim.deltas)) {
          if (delta < 0n) expect(token.toLowerCase()).toBe(s.tokenIn.toLowerCase());
        }
      }),
      { numRuns: 1000 },
    );
  });

  test("an allowlist violation names what the Policy would have to add", () => {
    fc.assert(
      fc.property(validScenario, (s) => {
        const policy = {
          ...s.policy,
          allowedChains: [],
          allowedContracts: { mainnet: [] },
          allowedTokens: {
            mainnet: (s.policy.allowedTokens.mainnet ?? []).filter((t) => t !== s.tokenOut),
          },
        };
        const r = evaluate(toInput({ ...s, policy }));
        expect(r.violations).toEqual(["chainNotAllowed", "contractNotAllowed", "tokenNotAllowed"]);
        expect(r.additions.chains).toEqual(["mainnet"]);
        // Each contract the steps call, once; the approval on the input token itself needs none.
        const called = s.steps
          .filter((st) => st.decoded.kind !== "erc20Approve")
          .map((st) => st.to);
        expect(r.additions.contracts.toSorted()).toEqual(called.toSorted());
        expect(r.additions.tokens).toEqual([s.tokenOut]);
        expect(r.additions.recipients).toEqual([]);
        expect(ownerMayApprove(r)).toBe(true);
      }),
      { numRuns: 50 },
    );
  });

  test("a step that does not match its action adds nothing to offer", () => {
    fc.assert(
      fc.property(validScenario, strangerArb, (s, to) => {
        const steps = s.steps.map((st) =>
          st.decoded.kind === "routerExecute" ? { ...st, to } : st,
        );
        const r = evaluate(toInput({ ...s, steps }));
        expect(r.violations).toEqual(["unexpectedCall"]);
        expect(r.additions.contracts).toEqual([]);
        expect(ownerMayApprove(r)).toBe(false);
      }),
      { numRuns: 50 },
    );
  });

  test("violations come back in a fixed order without duplicates", () => {
    fc.assert(
      fc.property(validScenario, (s) => {
        const all = toInput({
          ...s,
          simOk: false,
          outflowCents: null,
          now: s.expiresAt,
          policy: { ...s.policy, allowedChains: [] },
        });
        expect(evaluate(all).violations).toEqual([
          "chainNotAllowed",
          "simulationFailed",
          "valuationUnavailable",
          "expired",
        ]);
      }),
      { numRuns: 20 },
    );
  });
});

describe("minimumOut", () => {
  test("is exact and rounds up", () => {
    expect(minimumOut(10_000n, 50)).toBe(9_950n);
    expect(minimumOut(1n, 50)).toBe(1n);
    expect(minimumOut(3n, 3_333)).toBe(3n);
    expect(minimumOut(10n ** 30n, 0)).toBe(10n ** 30n);
    expect(minimumOut(123n, 10_000)).toBe(0n);
  });
});

describe("approval gates", () => {
  const blocking = [...SAFETY_VIOLATIONS];

  test("the owner may approve anything without a safety violation", () => {
    const ownersOwn: Violation[] = [
      "chainNotAllowed",
      "contractNotAllowed",
      "tokenNotAllowed",
      "recipientNotSaved",
      "perTxCapExceeded",
      "dailyCapExceeded",
      "depositLimitExceeded",
    ];
    expect(ownerMayApprove({ violations: ownersOwn })).toBe(true);
    for (const v of blocking) expect(ownerMayApprove({ violations: [v] })).toBe(false);
  });

  test("Autopilot approves only in autopilot mode, unpaused, with every check passing", () => {
    fc.assert(
      fc.property(
        validScenario,
        fc.boolean(),
        fc.constantFrom("ask", "autopilot"),
        (s, paused, mode) => {
          const policy = { ...s.policy, paused, approvalMode: mode as "ask" | "autopilot" };
          const result = evaluate(toInput({ ...s, policy }));
          expect(autopilotMayApprove(policy, result)).toBe(mode === "autopilot" && !paused);
          expect(autopilotMayApprove(policy, { ok: false })).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });
});
