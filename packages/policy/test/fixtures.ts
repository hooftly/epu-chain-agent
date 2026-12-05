import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  ChainProfile,
  NATIVE_TOKEN,
  type Policy,
  type SimResult,
} from "@epu-chain/shared";
import fc from "fast-check";
import type { PolicyInput, PolicyStep } from "../src/evaluate.ts";
import { defaultPolicy, minimumOut } from "../src/index.ts";

export const mainnet: ChainProfile = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
export const ROUTER = mainnet.uniswap.universalRouter.address;
export const PERMIT2 = mainnet.uniswap.permit2;
export const ACCOUNT = "0x00000000000000000000000000000000000000aa" as Address;
export const TOKENS: Address[] = [NATIVE_TOKEN as Address, ...mainnet.tokens.map((t) => t.address)];

/** An address not used by the profile, for "somewhere else" mutations. */
export const strangerArb = fc
  .uint8Array({ minLength: 20, maxLength: 20 })
  .map((b) => `0x${Buffer.from(b).toString("hex")}` as Address)
  .filter(
    (a) => !TOKENS.concat([ROUTER, PERMIT2]).some((t) => t.toLowerCase() === a.toLowerCase()),
  );

/** Everything a valid swap needs, in integer units so mutations stay exact. */
export interface Scenario {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  quotedOut: bigint;
  outDelta: bigint;
  slippageBps: number;
  perTxCents: number;
  dailyCents: number;
  outflowCents: number | null;
  spentCents: number;
  now: number;
  expiresAt: number;
  simOk: boolean;
  extraDeltas: Record<string, bigint>;
  foreignApprovals: SimResult["foreignApprovals"];
  policy: Policy;
  steps: PolicyStep[];
}

export function stepsFor(tokenIn: Address, amountIn: bigint): PolicyStep[] {
  const execute: PolicyStep = {
    to: ROUTER,
    decoded: {
      kind: "routerExecute",
      router: ROUTER,
      commands: "0x00",
      deadline: 2n ** 40n,
      value: 0n,
    },
  };
  if (tokenIn === NATIVE_TOKEN) return [execute];
  return [
    {
      to: tokenIn,
      decoded: { kind: "erc20Approve", token: tokenIn, spender: PERMIT2, amount: amountIn },
    },
    {
      to: PERMIT2,
      decoded: {
        kind: "permit2Approve",
        token: tokenIn,
        spender: ROUTER,
        amount: amountIn,
        expiration: 1,
      },
    },
    execute,
  ];
}

/** Scenarios that satisfy every Policy check. */
export const validScenario: fc.Arbitrary<Scenario> = fc
  .record({
    pair: fc.uniqueArray(fc.constantFrom(...TOKENS), { minLength: 2, maxLength: 2 }),
    amountIn: fc.bigInt({ min: 1n, max: 10n ** 30n }),
    quotedOut: fc.bigInt({ min: 0n, max: 10n ** 30n }),
    surplus: fc.bigInt({ min: 0n, max: 10n ** 20n }),
    slippageBps: fc.integer({ min: 0, max: 10_000 }),
    perTxCents: fc.integer({ min: 0, max: 10_000_000_00 }),
    outflowShare: fc.double({ min: 0, max: 1, noNaN: true }),
    dailyExtraCents: fc.integer({ min: 0, max: 10_000_000_00 }),
    spentShare: fc.double({ min: 0, max: 1, noNaN: true }),
    now: fc.integer({ min: 0, max: 2 ** 40 }),
    ttl: fc.integer({ min: 1, max: 3_600_000 }),
    gains: fc.dictionary(
      fc.constantFrom(...TOKENS.map((t) => t.toLowerCase())),
      fc.bigInt({ min: 0n, max: 10n ** 20n }),
      { maxKeys: 3 },
    ),
  })
  .map((r) => {
    const [tokenIn, tokenOut] = r.pair as [Address, Address];
    const outflowCents = Math.floor(r.perTxCents * r.outflowShare);
    const dailyCents = outflowCents + r.dailyExtraCents;
    const spentCents = Math.floor(r.dailyExtraCents * r.spentShare);
    const policy: Policy = {
      ...defaultPolicy([mainnet]),
      approvalMode: "autopilot",
      perTxCapUsd: r.perTxCents / 100,
      dailyCapUsd: dailyCents / 100,
      maxSlippageBps: r.slippageBps,
    };
    const extraDeltas: Record<string, bigint> = {};
    for (const [t, v] of Object.entries(r.gains)) {
      if (t !== tokenIn.toLowerCase() && t !== tokenOut.toLowerCase()) extraDeltas[t] = v;
    }
    return {
      tokenIn,
      tokenOut,
      amountIn: r.amountIn,
      quotedOut: r.quotedOut,
      outDelta: minimumOut(r.quotedOut, r.slippageBps) + r.surplus,
      slippageBps: r.slippageBps,
      perTxCents: r.perTxCents,
      dailyCents,
      outflowCents,
      spentCents,
      now: r.now,
      expiresAt: r.now + r.ttl,
      simOk: true,
      extraDeltas,
      foreignApprovals: [],
      policy,
      steps: stepsFor(tokenIn, r.amountIn),
    };
  });

export function toInput(s: Scenario): PolicyInput {
  return {
    policy: s.policy,
    profile: mainnet,
    account: ACCOUNT,
    now: s.now,
    action: {
      steps: s.steps,
      intent: { kind: "swap", tokenIn: s.tokenIn, tokenOut: s.tokenOut, quotedOut: s.quotedOut },
      expiresAt: s.expiresAt,
    },
    sim: {
      ok: s.simOk,
      blockNumber: 1n,
      gasUsed: s.steps.map(() => 21_000n),
      deltas: { ...s.extraDeltas, [s.tokenIn]: -s.amountIn, [s.tokenOut]: s.outDelta },
      foreignApprovals: s.foreignApprovals,
      nftTransfers: [],
      stepDeltas: [],
    },
    outflowUsd: s.outflowCents === null ? null : s.outflowCents / 100,
    spentLast24hUsd: s.spentCents / 100,
  };
}
