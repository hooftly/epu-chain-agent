import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, isAppError } from "@epu-chain/shared";
import { parseQuote, TradingApi } from "../src/trading-api.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "trading-api");
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8")) as {
    status: number;
    headers: Record<string, string>;
    request: Record<string, unknown>;
    response: Record<string, unknown>;
  };

const KEY = "test-key-not-real-0123456789";
const SWAPPER = "0x8EB8a3b98659Cce290402893d0123abb75E3ab28" as Address;
const ETH = "0x0000000000000000000000000000000000000000" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const ROUTER = "0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85";

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeApi(
  responses: Array<{ status: number; body: unknown; headers?: Record<string, string> }>,
) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  let clock = 1_000_000;
  const api = new TradingApi({
    apiKey: KEY,
    fetch: async (url, init) => {
      calls.push({
        url,
        headers: init.headers as Record<string, string>,
        body: JSON.parse(init.body as string),
      });
      const next = responses.shift();
      if (!next) throw new Error("no more fake responses");
      return new Response(JSON.stringify(next.body), {
        status: next.status,
        headers: { "x-universal-router-version": "2.1.2", ...next.headers },
      });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    now: () => clock,
  });
  return {
    api,
    calls,
    sleeps,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const ethToUsdc = {
  type: "EXACT_INPUT" as const,
  amount: 10n ** 16n,
  tokenIn: ETH,
  tokenOut: USDC,
  chainId: 1,
  swapper: SWAPPER,
  slippageBps: 50,
};

describe("quote", () => {
  test("sends the fixed headers and classic-only, onchain-permit request", async () => {
    const f = fixture("quote-eth-usdc");
    const { api, calls } = fakeApi([{ status: 200, body: f.response }]);
    await api.quote(ethToUsdc);
    const call = calls[0] as Call;
    expect(call.url).toBe("https://trade-api.gateway.uniswap.org/v1/quote");
    expect(call.headers).toEqual({
      "x-api-key": KEY,
      "content-type": "application/json",
      accept: "application/json",
      "x-universal-router-version": "2.1.2",
    });
    expect(call.body).toEqual({
      type: "EXACT_INPUT",
      amount: "10000000000000000",
      tokenInChainId: 1,
      tokenOutChainId: 1,
      tokenIn: ETH,
      tokenOut: USDC,
      swapper: SWAPPER,
      slippageTolerance: 0.5,
      routingPreference: "BEST_PRICE",
      protocols: ["V2", "V3", "V4"],
      generatePermitAsTransaction: true,
      permitAmount: "EXACT",
    });
  });

  test("parses a native-input quote with no permit step", () => {
    const q = parseQuote(fixture("quote-eth-usdc").response);
    expect(q.routing).toBe("CLASSIC");
    expect(q.tokenIn).toBe(ETH);
    expect(q.tokenOut).toBe(USDC);
    expect(q.amountIn).toBe(10n ** 16n);
    expect(q.amountOut).toBe(16_136_934n);
    expect(q.minimumOut).toBe(16_056_249n);
    expect(q.permitTransaction).toBeNull();
    expect(q.blockNumber).toBe(26_553_397n);
    expect(q.recipient).toBe(SWAPPER);
  });

  test("parses an ERC-20 input quote whose permit is an onchain Permit2.approve", () => {
    const q = parseQuote(fixture("quote-usdc-eth").response);
    const permit = q.permitTransaction;
    expect(permit?.to).toBe(PERMIT2);
    expect(permit?.data.slice(0, 10)).toBe("0x87517c45");
    expect(permit?.value).toBe(0n);
    expect(permit?.gasLimit).toBe(55_407n);
  });

  test("parses an exact-output quote with its maximum input", () => {
    const q = parseQuote(fixture("quote-usdc-eth-exactout").response);
    expect(q.tradeType).toBe("EXACT_OUTPUT");
    expect(q.maximumIn >= q.amountIn).toBe(true);
  });

  test("refuses non-classic routing and typed-data permits", () => {
    const base = fixture("quote-usdc-eth").response;
    for (const routing of ["DUTCH_V2", "PRIORITY", "BRIDGE"]) {
      try {
        parseQuote({ ...base, routing });
        throw new Error("expected refusal");
      } catch (e) {
        expect(isAppError(e, "NonClassicRouting")).toBe(true);
      }
    }
    try {
      parseQuote({ ...base, permitData: { domain: {}, types: {}, values: {} } });
      throw new Error("expected refusal");
    } catch (e) {
      expect(isAppError(e, "TypedDataRequired")).toBe(true);
    }
  });

  test("caches the same request for 15 seconds, but not failures", async () => {
    const ok = fixture("quote-eth-usdc").response;
    const { api, calls, advance } = fakeApi([
      { status: 500, body: { errorCode: "InternalError" } },
      { status: 200, body: ok },
      { status: 200, body: ok },
    ]);
    await expect(api.quote(ethToUsdc)).rejects.toThrow();
    await api.quote(ethToUsdc);
    await api.quote(ethToUsdc);
    expect(calls.length).toBe(2);
    advance(15_000);
    await api.quote(ethToUsdc);
    expect(calls.length).toBe(3);
  });

  test("rejects slippage outside 0–10000 bps without calling the API", async () => {
    const { api, calls } = fakeApi([]);
    await expect(api.quote({ ...ethToUsdc, slippageBps: 10_001 })).rejects.toThrow();
    await expect(api.quote({ ...ethToUsdc, slippageBps: 0.5 })).rejects.toThrow();
    expect(calls.length).toBe(0);
  });
});

describe("errors and retries", () => {
  test("backs off 0.5, 1 and 2 seconds on 429 before giving up", async () => {
    const limited = { status: 429, body: { errorCode: "RateLimitExceeded" } };
    const { api, sleeps, calls } = fakeApi([limited, limited, limited, limited]);
    const err = await api.quote(ethToUsdc).catch((e) => e);
    expect(sleeps).toEqual([500, 1_000, 2_000]);
    expect(calls.length).toBe(4);
    expect(isAppError(err, "UpstreamError")).toBe(true);
    expect(err.detail).toEqual({ status: 429, errorCode: "RateLimitExceeded" });
  });

  test("recovers when a retry succeeds", async () => {
    const { api, sleeps } = fakeApi([
      { status: 429, body: {} },
      { status: 200, body: fixture("quote-eth-usdc").response },
    ]);
    expect((await api.quote(ethToUsdc)).amountOut).toBe(16_136_934n);
    expect(sleeps).toEqual([500]);
  });

  test("passes the API's errorCode through without the key", async () => {
    const f = fixture("quote-bad-token");
    const { api } = fakeApi([{ status: f.status, body: f.response }]);
    const err = await api.quote(ethToUsdc).catch((e) => e);
    expect(isAppError(err, "UpstreamError")).toBe(true);
    expect(err.detail.errorCode).toBe("NoRouteFoundError");
    expect(err.message).toContain("No route with sufficient liquidity");
    expect(JSON.stringify({ m: err.message, d: err.detail })).not.toContain(KEY);
  });

  test("refuses an answer for a different router version", async () => {
    const { api } = fakeApi([
      {
        status: 200,
        body: fixture("quote-eth-usdc").response,
        headers: { "x-universal-router-version": "2.0" },
      },
    ]);
    const err = await api.quote(ethToUsdc).catch((e) => e);
    expect(isAppError(err, "UpstreamError")).toBe(true);
  });
});

describe("checkApproval and swap", () => {
  test("checkApproval returns the Permit2 approval transaction", async () => {
    const f = fixture("check-approval-usdc");
    const { api, calls } = fakeApi([{ status: 200, body: f.response }]);
    const r = await api.checkApproval({
      walletAddress: SWAPPER,
      token: USDC,
      amount: 25_000_000n,
      chainId: 1,
    });
    expect(calls[0]?.body).toEqual({
      walletAddress: SWAPPER,
      token: USDC,
      amount: "25000000",
      chainId: 1,
    });
    expect(r.cancel).toBeNull();
    expect(r.approval?.to).toBe(USDC);
    expect(r.approval?.data.slice(0, 10)).toBe("0x095ea7b3");
  });

  test("swap sends the raw quote and returns the router call", async () => {
    const quote = parseQuote(fixture("quote-eth-usdc").response);
    const f = fixture("swap-eth-usdc");
    const { api, calls } = fakeApi([{ status: 200, body: f.response }]);
    const tx = await api.swap({ quote });
    expect(calls[0]?.url).toEndWith("/swap");
    expect(calls[0]?.body).toEqual({
      quote: quote.raw,
      refreshGasPrice: true,
    });
    expect(tx.to).toBe(ROUTER);
    expect(tx.data.slice(0, 10)).toBe("0x3593564c");
    expect(tx.value).toBe(10n ** 16n);
    expect(tx.chainId).toBe(1);
  });
});
