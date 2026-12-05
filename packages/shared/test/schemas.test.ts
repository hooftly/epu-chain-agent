import { describe, expect, test } from "bun:test";
import {
  Address,
  BigIntish,
  ChainProfile,
  harnessFor,
  InferenceSource,
  PendingAction,
  SAFETY_VIOLATIONS,
  toJson,
  Violation,
} from "../src/index.ts";

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";

describe("primitives", () => {
  test("Address normalizes to checksummed form", () => {
    expect(Address.parse(WETH.toLowerCase())).toBe(WETH);
  });

  test("Address rejects malformed input", () => {
    expect(Address.safeParse("0x1234").success).toBe(false);
    expect(Address.safeParse("not an address").success).toBe(false);
  });

  test("BigIntish accepts bigint and integer strings only", () => {
    expect(BigIntish.parse(5n)).toBe(5n);
    expect(BigIntish.parse("-12")).toBe(-12n);
    expect(BigIntish.safeParse("1.5").success).toBe(false);
    expect(BigIntish.safeParse(3).success).toBe(false);
  });
});

describe("harnessFor", () => {
  test("maps each inference source to its harness", () => {
    expect(harnessFor({ kind: "subscription", vendor: "anthropic" })).toBe("claude-code");
    expect(harnessFor({ kind: "subscription", vendor: "openai" })).toBe("codex");
    expect(harnessFor({ kind: "anthropic-api", model: "claude-opus-5-5" })).toBe("claude-code");
    expect(
      harnessFor({
        kind: "openai-compatible",
        sourceId: "local",
        baseUrl: "http://127.0.0.1:8080/v1",
        model: "inkling-2-mini",
        hasKey: false,
      }),
    ).toBe("omp");
  });
});

describe("subscription models", () => {
  test("a model is optional and can never read as a CLI option", () => {
    const sub = (model?: string) =>
      InferenceSource.safeParse({ kind: "subscription", vendor: "openai", model }).success;
    expect(sub()).toBe(true);
    for (const m of ["fable", "opus", "gpt-6.2-sol", "sonnet[1m]", "org/model:8b"])
      expect(sub(m)).toBe(true);
    for (const m of [
      "",
      "-m",
      "--dangerously-skip-permissions",
      "a b",
      "x;y",
      "a\nb",
      "é",
      "a".repeat(101),
    ])
      expect(sub(m)).toBe(false);
  });
});

describe("policy enums", () => {
  test("safety violations are all valid violations", () => {
    for (const v of SAFETY_VIOLATIONS) expect(Violation.options).toContain(v);
  });
});

describe("ChainProfile", () => {
  test("rejects ids and secret names in the wrong shape", () => {
    const base = {
      id: "Mainnet",
      chainId: 1,
      name: "Ethereum",
      rpcSecret: "mainnet-rpc",
      explorer: "https://etherscan.io",
      nativeSymbol: "ETH",
      wrappedNative: WETH,
      referenceStable: WETH,
      multicall3: WETH,
      uniswap: {},
      tokens: [],
    };
    const r = ChainProfile.safeParse(base);
    expect(r.success).toBe(false);
    const paths = r.error?.issues.map((i) => i.path[0]);
    expect(paths).toContain("id");
    expect(paths).toContain("rpcSecret");
  });
});

describe("PendingAction JSON round trip", () => {
  test("bigints survive toJson and parse", () => {
    const action = {
      id: "pa_abcdefghijk2",
      sessionId: null,
      profileId: "mainnet",
      account: WETH,
      kind: "swap",
      summary: {
        side: "exactIn",
        tokenIn: WETH,
        tokenOut: WETH,
        symbolIn: "ETH",
        symbolOut: "USDC",
        decimalsIn: 18,
        decimalsOut: 6,
        amountIn: 10n ** 18n,
        amountOut: 3_000_000_000n,
        minimumOut: 2_985_000_000n,
        priceImpactPct: 0.01,
        gasFeeUsd: "1.20",
        route: "ETH > USDC",
      },
      steps: [{ to: WETH, from: WETH, data: "0x", value: 10n ** 18n, chainId: 1 }],
      decoded: [{ kind: "wrap", amount: 10n ** 18n }],
      quote: { requestId: "r1", amountOut: 3_000_000_000n },
      sim: {
        ok: true,
        blockNumber: 1n,
        gasUsed: [21_000n],
        deltas: { [WETH]: -(10n ** 18n) },
        foreignApprovals: [],
      },
      policy: { ok: true, violations: [] },
      status: "prepared",
      createdAt: 1,
      expiresAt: 2,
      txHashes: [],
    };
    const parsed = PendingAction.parse(JSON.parse(toJson(action)));
    if (parsed.kind !== "swap") throw new Error("expected a swap");
    expect(parsed.summary.amountIn).toBe(10n ** 18n);
    // Stored before Pending Actions had per-kind schemas: no token labels, no NFT transfers.
    expect(parsed.tokens).toEqual({});
    expect(parsed.sim.nftTransfers).toEqual([]);
    expect(parsed.sim.deltas[WETH]).toBe(-(10n ** 18n));
    expect(parsed.steps[0]?.value).toBe(10n ** 18n);
    // Stored before swaps could be routed without the Trading API: they came from the API.
    expect(parsed.summary.source).toBe("tradingApi");
    const direct = PendingAction.parse(
      JSON.parse(
        toJson({
          ...action,
          summary: { ...action.summary, source: "direct" },
          quote: { requestId: null, amountOut: 3_000_000_000n },
        }),
      ),
    );
    if (direct.kind !== "swap") throw new Error("expected a swap");
    expect(direct.summary.source).toBe("direct");
    expect(direct.quote?.requestId).toBeNull();
  });
});
