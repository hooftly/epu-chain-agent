import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import {
  BaseError,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  getAddress,
  type Hex,
  InternalRpcError,
  maxUint256,
  multicall3Abi,
  type PublicClient,
  TimeoutError,
  zeroAddress,
} from "viem";
import { decodeStep, ROUTER_EXECUTE_ABI } from "../src/decode.ts";
import {
  ADDRESS_THIS,
  bestQuote,
  buildDirectSwap,
  candidatePaths,
  type DirectQuote,
  directApprovals,
  encodePath,
  encodeReversedPath,
  type Hop,
  MAX_SQRT_PRICE_LIMIT,
  MIN_SQRT_PRICE_LIMIT,
  MSG_SENDER,
  maximumInFor,
  minimumOutFor,
  NO_ROUTE,
  type PathQuote,
  PERMIT_SECONDS,
  partlyFilled,
  QUOTER_ABI,
  quoteDirect,
  routeString,
  V3_SWAP_PARAMS,
  WRAP_PARAMS,
} from "../src/direct.ts";
import type { V3Pool } from "../src/onchain.ts";

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
const WETH = mainnet.wrappedNative;
const USDC = getAddress("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48");
const UNI = getAddress("0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984");

let n = 0;
function pool(a: Address, b: Address, fee: number, liquidity: bigint): V3Pool {
  const [token0, token1] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
  n += 1;
  return {
    address: getAddress(`0x${n.toString(16).padStart(40, "0")}`),
    fee,
    token0,
    token1,
    decimals0: 18,
    decimals1: 18,
    liquidity,
  };
}

describe("paths", () => {
  const one: Hop[] = [{ pool: USDC, fee: 500, tokenIn: WETH, tokenOut: USDC }];
  const two: Hop[] = [
    { pool: USDC, fee: 3_000, tokenIn: UNI, tokenOut: WETH },
    { pool: USDC, fee: 500, tokenIn: WETH, tokenOut: USDC },
  ];
  const hex = (a: string) => a.slice(2).toLowerCase();

  test("a path is token, fee, token, packed", () => {
    expect(encodePath(one)).toBe(`0x${hex(WETH)}0001f4${hex(USDC)}`);
    expect(encodePath(two)).toBe(`0x${hex(UNI)}000bb8${hex(WETH)}0001f4${hex(USDC)}`);
  });

  test("exact output takes the path from the output back to the input", () => {
    expect(encodeReversedPath(two)).toBe(`0x${hex(USDC)}0001f4${hex(WETH)}000bb8${hex(UNI)}`);
  });

  test("the route string reads like the Trading API's", () => {
    expect(routeString(two)).toBe(`[v3] 100.00% = [0.3%] ${USDC} [0.05%] ${USDC}`);
    expect(routeString([{ ...one[0], fee: 100 } as Hop])).toContain("[0.01%]");
  });
});

describe("candidate paths", () => {
  test("every pair pool with liquidity, deepest first, oriented from the input", () => {
    const shallow = pool(UNI, USDC, 3_000, 10n);
    const deep = pool(UNI, USDC, 500, 1_000n);
    const empty = pool(UNI, USDC, 100, 0n);
    const paths = candidatePaths(UNI, WETH, [shallow, empty, deep], [], []);
    expect(paths.map((p) => p.map((h) => h.pool))).toEqual([[deep.address], [shallow.address]]);
    expect(paths[0]?.[0]).toMatchObject({ tokenIn: UNI, tokenOut: USDC, fee: 500 });
  });

  test("routes through the wrapped token pair the two deepest pools of each leg", () => {
    const legIn = [10n, 30n, 20n, 0n].map((l, i) =>
      pool(UNI, WETH, [100, 500, 3_000, 10_000][i] as number, l),
    );
    const legOut = [5n, 50n, 500n].map((l, i) =>
      pool(WETH, USDC, [100, 500, 3_000][i] as number, l),
    );
    const paths = candidatePaths(UNI, WETH, [], legIn, legOut);
    expect(paths).toHaveLength(4);
    for (const p of paths) {
      expect(p.map((h) => [h.tokenIn, h.tokenOut])).toEqual([
        [UNI, WETH],
        [WETH, USDC],
      ]);
    }
    const fees = paths.map((p) => p.map((h) => h.fee));
    expect(fees).toEqual([
      [500, 3_000],
      [500, 500],
      [3_000, 3_000],
      [3_000, 500],
    ]);
  });

  test("no pools, no paths", () => {
    expect(candidatePaths(UNI, WETH, [pool(UNI, USDC, 500, 0n)], [], [])).toEqual([]);
  });
});

describe("choosing a quote", () => {
  const q = (amount: bigint, gasEstimate: bigint): PathQuote => ({ hops: [], amount, gasEstimate });

  test("exact input takes the most output, exact output the least input", () => {
    const quotes = [q(100n, 1n), q(300n, 1n), q(200n, 1n)];
    expect(bestQuote(quotes, true)?.amount).toBe(300n);
    expect(bestQuote(quotes, false)?.amount).toBe(100n);
  });

  test("less gas breaks a tie, and empty quotes never win", () => {
    expect(bestQuote([q(5n, 90n), q(5n, 60n)], true)?.gasEstimate).toBe(60n);
    expect(bestQuote([q(0n, 1n), q(7n, 1n)], false)?.amount).toBe(7n);
    expect(bestQuote([q(0n, 1n)], true)).toBeNull();
    expect(bestQuote([], true)).toBeNull();
  });
});

/** One scripted QuoterV2 answer for a path, or a revert. */
type Answer = { amount: bigint; sqrtAfter?: bigint[] } | "revert" | "empty";

/**
 * A chain with three pools (UNI/USDC 0.3%, UNI/WETH 0.3%, WETH/USDC 0.05%) and a QuoterV2 whose
 * answers the test scripts per path. `failWith` makes the quote call itself fail.
 */
function scriptedChain(
  answer: (path: Hex, exactIn: boolean, amount: bigint) => Answer,
  failWith?: unknown,
) {
  const key = (a: Address, b: Address, fee: number) =>
    `${[a.toLowerCase(), b.toLowerCase()].sort().join()}:${fee}`;
  const pools: Record<string, Address> = {
    [key(UNI, USDC, 3_000)]: getAddress(`0x${"a3".repeat(20)}`),
    [key(UNI, WETH, 3_000)]: getAddress(`0x${"a2".repeat(20)}`),
    [key(WETH, USDC, 500)]: getAddress(`0x${"a1".repeat(20)}`),
  };
  const seen: { path: Hex; amount: bigint; exactIn: boolean }[] = [];
  const client = {
    getBlockNumber: async () => 100n,
    multicall: async ({ contracts }: { contracts: { functionName: string; args?: unknown[] }[] }) =>
      contracts.map((c) => {
        if (c.functionName === "getPool") {
          const [t0, t1, fee] = c.args as [Address, Address, number];
          return pools[key(t0, t1, fee)] ?? zeroAddress;
        }
        if (c.functionName === "liquidity") return 10n ** 20n;
        return 18; // decimals
      }),
    call: async ({ to, data }: { to: Address; data: Hex }) => {
      expect(to).toBe(mainnet.multicall3);
      if (failWith) throw failWith;
      const [calls] = decodeFunctionData({ abi: multicall3Abi, data }).args as unknown as [
        readonly { target: Address; callData: Hex }[],
      ];
      const results = calls.map((c) => {
        expect(c.target).toBe(mainnet.uniswap.v3QuoterV2);
        const q = decodeFunctionData({ abi: QUOTER_ABI, data: c.callData });
        const [path, amount] = q.args as [Hex, bigint];
        const exactIn = q.functionName === "quoteExactInput";
        seen.push({ path, amount, exactIn });
        const a = answer(path, exactIn, amount);
        if (a === "revert") return { success: false, returnData: "0x" as Hex };
        if (a === "empty") return { success: true, returnData: "0x" as Hex };
        return {
          success: true,
          returnData: encodeFunctionResult({
            abi: QUOTER_ABI,
            functionName: q.functionName,
            result: [a.amount, a.sqrtAfter ?? [2n ** 96n], [1], 100_000n],
          }),
        };
      });
      return {
        data: encodeFunctionResult({
          abi: multicall3Abi,
          functionName: "aggregate3",
          result: results,
        }),
      };
    },
  } as unknown as PublicClient;
  return { client, seen };
}

const quoteInput = (tokenIn: Address, tokenOut: Address, exactIn: boolean, amount: bigint) => ({
  type: exactIn ? ("EXACT_INPUT" as const) : ("EXACT_OUTPUT" as const),
  amount,
  tokenIn,
  tokenOut,
  chainId: 1,
  swapper: ACCOUNT,
  slippageBps: 50,
});

/** A one-hop path is 20 + 3 + 20 bytes. */
const ONE_HOP_HEX = 2 + 43 * 2;

describe("quoting onchain", () => {
  test("exact in: the amount is the input; the output gets the slippage floor", async () => {
    const { client, seen } = scriptedChain(() => ({ amount: 2_000n }));
    const q = await quoteDirect(client, mainnet, quoteInput(NATIVE_TOKEN, USDC, true, 1_000n));
    expect(q).toMatchObject({
      source: "direct",
      tokenIn: NATIVE_TOKEN,
      amountIn: 1_000n,
      amountOut: 2_000n,
      minimumOut: minimumOutFor(2_000n, 50),
      maximumIn: 1_000n,
      blockNumber: 100n,
    });
    // ETH is quoted as WETH, in swap order; then the same path at a thousandth, for the price
    // impact, which is too small to measure here.
    expect(seen).toEqual([
      { path: encodePath(q.hops), amount: 1_000n, exactIn: true },
      { path: encodePath(q.hops), amount: 1n, exactIn: true },
    ]);
    expect(q.priceImpactPct).toBeNull();
    expect(q.hops[0]).toMatchObject({ tokenIn: WETH, tokenOut: USDC, fee: 500 });
  });

  test("exact out: the amount is the output; the input gets the slippage ceiling", async () => {
    const { client, seen } = scriptedChain(() => ({ amount: 1_000n }));
    const q = await quoteDirect(client, mainnet, quoteInput(NATIVE_TOKEN, USDC, false, 2_000n));
    expect(q).toMatchObject({
      amountIn: 1_000n,
      amountOut: 2_000n,
      minimumOut: 2_000n,
      maximumIn: maximumInFor(1_000n, 50),
    });
    expect(seen).toEqual([
      { path: encodeReversedPath(q.hops), amount: 2_000n, exactIn: false },
      { path: encodeReversedPath(q.hops), amount: 2n, exactIn: false },
    ]);
  });

  test("the price impact compares the swap's rate with a probe's at a thousandth of the size", async () => {
    const E18 = 10n ** 18n;
    // 2,000 USDC units per unit of ETH for the probe; 3% less for the whole swap.
    const exactIn = scriptedChain((_p, _e, amount) => ({
      amount: amount === E18 ? 1_940n * E18 : 2_000n * amount,
    }));
    const q = await quoteDirect(exactIn.client, mainnet, quoteInput(NATIVE_TOKEN, USDC, true, E18));
    expect(exactIn.seen.map((s) => s.amount)).toEqual([E18, E18 / 1_000n]);
    expect(q.priceImpactPct).toBe(3);
    // Exact output: the whole swap costs 3% more input per unit out than the probe.
    const out = 2_000n * E18;
    const exactOut = scriptedChain((_p, _e, amount) => ({
      amount: amount === out ? (E18 * 103n) / 100n : amount / 2_000n,
    }));
    const r = await quoteDirect(
      exactOut.client,
      mainnet,
      quoteInput(NATIVE_TOKEN, USDC, false, out),
    );
    expect(r.priceImpactPct).toBeCloseTo(2.91, 2);
  });

  test("the route through WETH wins when it returns more", async () => {
    const { client, seen } = scriptedChain((path) => ({
      amount: path.length === ONE_HOP_HEX ? 90n : 95n,
    }));
    const q = await quoteDirect(client, mainnet, quoteInput(UNI, USDC, true, 100n));
    expect(seen.length).toBe(2);
    expect(q.amountOut).toBe(95n);
    expect(q.hops.map((h) => h.tokenOut)).toEqual([WETH, USDC]);
  });

  test("each hop's price after the swap is kept in swap order, for exact input and output", async () => {
    // The quoter lists prices in path order, and an exact-output path runs from the output back.
    const [first, second] = [3n * 2n ** 96n, 5n * 2n ** 96n];
    const twoHops = () =>
      scriptedChain((path, isIn) =>
        path.length === ONE_HOP_HEX
          ? "revert"
          : { amount: 95n, sqrtAfter: isIn ? [first, second] : [second, first] },
      ).client;
    for (const exactIn of [true, false]) {
      const q = await quoteDirect(twoHops(), mainnet, quoteInput(UNI, USDC, exactIn, 100n));
      expect(q.hops.map((h) => h.tokenOut)).toEqual([WETH, USDC]);
      expect(q.sqrtPricesAfter).toEqual([first, second]);
    }
  });

  test("a route that runs out of liquidity is not used, however much it quotes", async () => {
    // The direct pool fills only part of the input (its price ends at the limit), so its larger
    // output would set a minimum the full swap could never meet.
    const { client } = scriptedChain((path) =>
      path.length === ONE_HOP_HEX
        ? { amount: 99n, sqrtAfter: [MAX_SQRT_PRICE_LIMIT] }
        : { amount: 95n },
    );
    const q = await quoteDirect(client, mainnet, quoteInput(UNI, USDC, true, 100n));
    expect(q.amountOut).toBe(95n);
    expect(q.hops).toHaveLength(2);
    // With every route partly filled, there is none.
    const { client: dry } = scriptedChain(() => ({
      amount: 50n,
      sqrtAfter: [2n ** 96n, MIN_SQRT_PRICE_LIMIT],
    }));
    const e = await quoteDirect(dry, mainnet, quoteInput(UNI, USDC, true, 100n)).catch((x) => x);
    expect(e.message).toBe(NO_ROUTE);
  });

  test("partly filled means a hop's price ended at a limit", () => {
    expect(partlyFilled([2n ** 96n, 2n ** 90n])).toBe(false);
    expect(partlyFilled([2n ** 96n, MIN_SQRT_PRICE_LIMIT])).toBe(true);
    expect(partlyFilled([MAX_SQRT_PRICE_LIMIT])).toBe(true);
    expect(partlyFilled([MAX_SQRT_PRICE_LIMIT + 1n, MIN_SQRT_PRICE_LIMIT - 1n])).toBe(false);
  });

  test("an answer that is not a quote counts as no quote for that path", async () => {
    const { client } = scriptedChain((path) =>
      path.length === ONE_HOP_HEX ? "empty" : { amount: 95n },
    );
    const q = await quoteDirect(client, mainnet, quoteInput(UNI, USDC, true, 100n));
    expect(q.amountOut).toBe(95n);
    const { client: none } = scriptedChain(() => "empty");
    const e = await quoteDirect(none, mainnet, quoteInput(UNI, USDC, true, 100n)).catch((x) => x);
    expect(e.message).toBe(NO_ROUTE);
  });

  test("every path reverting means no route can fill the amount", async () => {
    const { client } = scriptedChain(() => "revert");
    const e = await quoteDirect(client, mainnet, quoteInput(UNI, USDC, true, 100n)).catch((x) => x);
    expect(e.code).toBe("UnavailableOnChain");
    expect(e.message).toBe(NO_ROUTE);
  });

  test("a failed quote call is the RPC's failure, and its URL is not repeated", async () => {
    const secret = "http://127.0.0.1:9/secret-key";
    const failures: [unknown, string][] = [
      [new TimeoutError({ body: {}, url: secret }), "took too long"],
      // viem reads -32603 as a revert when it decodes a contract call; here it is not "no route".
      [new InternalRpcError(new BaseError(`internal error at ${secret}`)), "could not answer"],
      [new Error(`socket hang up ${secret}`), "could not answer"],
    ];
    for (const [failure, text] of failures) {
      const { client } = scriptedChain(() => ({ amount: 1n }), failure);
      const e = await quoteDirect(client, mainnet, quoteInput(UNI, USDC, true, 100n)).catch(
        (x) => x,
      );
      expect(e.code).toBe("UpstreamError");
      expect(e.message).toContain(text);
      expect(e.message).not.toContain("secret-key");
    }
  });
});

describe("slippage bounds", () => {
  test("minimum out rounds up, maximum in rounds down", () => {
    expect(minimumOutFor(10_000n, 50)).toBe(9_950n);
    expect(minimumOutFor(1_001n, 50)).toBe(996n); // 995.995 → 996
    expect(maximumInFor(10_000n, 50)).toBe(10_050n);
    expect(maximumInFor(1_001n, 50)).toBe(1_006n); // 1006.005 → 1006
    expect(minimumOutFor(123n, 0)).toBe(123n);
    expect(maximumInFor(123n, 0)).toBe(123n);
  });
});

const ACCOUNT = getAddress("0x5815b8E85E1EfC54e73F3F10c82a753198Bf7e59");
const ROUTER = mainnet.uniswap.universalRouter.address;
const PERMIT2 = mainnet.uniswap.permit2;
const DEADLINE = 1_800_000_000n;

function quote(tokenIn: Address, tokenOut: Address, exactIn: boolean): DirectQuote {
  const a = tokenIn === NATIVE_TOKEN ? WETH : tokenIn;
  const b = tokenOut === NATIVE_TOKEN ? WETH : tokenOut;
  return {
    source: "direct",
    tradeType: exactIn ? "EXACT_INPUT" : "EXACT_OUTPUT",
    tokenIn,
    tokenOut,
    amountIn: 1_000n,
    amountOut: 2_000n,
    minimumOut: exactIn ? 1_990n : 2_000n,
    maximumIn: exactIn ? 1_000n : 1_005n,
    hops: [{ pool: USDC, fee: 500, tokenIn: a, tokenOut: b }],
    sqrtPricesAfter: [2n ** 96n],
    routeString: "",
    priceImpactPct: null,
    gasFeeUsd: null,
    gasEstimate: 0n,
    blockNumber: 1n,
  };
}

/** The router call, decoded by the app's own decoder, then each command's input. */
function decodeSwap(q: DirectQuote) {
  const t = buildDirectSwap(mainnet, q, { account: ACCOUNT, deadline: DEADLINE });
  expect(t).toMatchObject({ to: ROUTER, from: ACCOUNT, chainId: 1 });
  const step = decodeStep(mainnet, t);
  if (step.kind !== "routerExecute") throw new Error("not a router call");
  expect(step.deadline).toBe(DEADLINE);
  const [, inputs] = decodeFunctionData({ abi: ROUTER_EXECUTE_ABI, data: t.data }).args as [
    Hex,
    readonly Hex[],
    bigint,
  ];
  const commands = (step.commands.slice(2).match(/../g) ?? []).map((c) => Number.parseInt(c, 16));
  const decoded = commands.map((c, k) => {
    const input = inputs[k] as Hex;
    return c <= 1
      ? { c, swap: decodeAbiParameters(V3_SWAP_PARAMS, input) }
      : { c, wrap: decodeAbiParameters(WRAP_PARAMS, input) };
  });
  return { value: t.value, decoded };
}

describe("building the swap", () => {
  test("a v3 swap input has the router's layout, as in a recorded Trading API swap", () => {
    // USDC to ETH: commands 0x00 (V3_SWAP_EXACT_IN), 0x0c (UNWRAP_WETH). The calldata ends with
    // the API's 22-byte suffix.
    const recorded = JSON.parse(
      readFileSync(join(import.meta.dir, "fixtures", "trading-api", "swap-usdc-eth.json"), "utf8"),
    ).response.swap.data as string;
    const { args } = decodeFunctionData({
      abi: ROUTER_EXECUTE_ABI,
      data: recorded.slice(0, -44) as Hex,
    });
    const [commands, inputs] = args as [Hex, readonly Hex[], bigint];
    expect(commands).toBe("0x000c");
    const swap = inputs[0] as Hex;
    const fields = decodeAbiParameters(V3_SWAP_PARAMS, swap);
    expect(encodeAbiParameters(V3_SWAP_PARAMS, fields)).toBe(swap);
    expect(fields[5]).toEqual([]);
    const unwrap = inputs[1] as Hex;
    expect(encodeAbiParameters(WRAP_PARAMS, decodeAbiParameters(WRAP_PARAMS, unwrap))).toBe(unwrap);
  });

  const sender = getAddress(MSG_SENDER);
  const router = getAddress(ADDRESS_THIS);
  const path = encodePath([{ pool: USDC, fee: 500, tokenIn: WETH, tokenOut: USDC }]);
  const back = encodePath([{ pool: USDC, fee: 500, tokenIn: USDC, tokenOut: WETH }]);

  test("ERC-20 to ERC-20, exact in: one swap the account pays for through Permit2", () => {
    const { value, decoded } = decodeSwap(quote(UNI, USDC, true));
    expect(value).toBe(0n);
    expect(decoded).toEqual([
      {
        c: 0x00,
        swap: [sender, 1_000n, 1_990n, encodePath(quote(UNI, USDC, true).hops), true, []],
      },
    ]);
  });

  test("ETH to ERC-20, exact in: the router wraps the ETH sent, pays, and returns any WETH left", () => {
    const { value, decoded } = decodeSwap(quote(NATIVE_TOKEN, USDC, true));
    expect(value).toBe(1_000n);
    expect(decoded).toEqual([
      { c: 0x0b, wrap: [router, 1_000n] },
      { c: 0x00, swap: [sender, 1_000n, 1_990n, path, false, []] },
      { c: 0x0c, wrap: [sender, 0n] },
    ]);
  });

  test("ERC-20 to ERC-20 through WETH, exact in: returns any WETH left between the hops", () => {
    const q: DirectQuote = {
      ...quote(UNI, USDC, true),
      hops: [
        { pool: USDC, fee: 3_000, tokenIn: UNI, tokenOut: WETH },
        { pool: USDC, fee: 500, tokenIn: WETH, tokenOut: USDC },
      ],
    };
    const { value, decoded } = decodeSwap(q);
    expect(value).toBe(0n);
    expect(decoded).toEqual([
      { c: 0x00, swap: [sender, 1_000n, 1_990n, encodePath(q.hops), true, []] },
      { c: 0x0c, wrap: [sender, 0n] },
    ]);
    // Exact output takes only what the hops need, so nothing is left to return.
    const out = decodeSwap({ ...q, tradeType: "EXACT_OUTPUT", maximumIn: 1_005n });
    expect(out.decoded.map((d) => d.c)).toEqual([0x01]);
  });

  test("ERC-20 to ETH, exact in: the router takes the WETH and unwraps at least the minimum", () => {
    const { value, decoded } = decodeSwap(quote(USDC, NATIVE_TOKEN, true));
    expect(value).toBe(0n);
    expect(decoded).toEqual([
      { c: 0x00, swap: [router, 1_000n, 1_990n, back, true, []] },
      { c: 0x0c, wrap: [sender, 1_990n] },
    ]);
  });

  test("ERC-20 to ERC-20, exact out: the path is reversed and the input capped", () => {
    const q = quote(UNI, USDC, false);
    const { value, decoded } = decodeSwap(q);
    expect(value).toBe(0n);
    expect(decoded).toEqual([
      { c: 0x01, swap: [sender, 2_000n, 1_005n, encodeReversedPath(q.hops), true, []] },
    ]);
  });

  test("ETH to ERC-20, exact out: wraps the most it may take and refunds the rest", () => {
    const { value, decoded } = decodeSwap(quote(NATIVE_TOKEN, USDC, false));
    expect(value).toBe(1_005n);
    expect(decoded).toEqual([
      { c: 0x0b, wrap: [router, 1_005n] },
      {
        c: 0x01,
        swap: [
          sender,
          2_000n,
          1_005n,
          encodePath([{ pool: USDC, fee: 500, tokenIn: USDC, tokenOut: WETH }]),
          false,
          [],
        ],
      },
      { c: 0x0c, wrap: [sender, 0n] },
    ]);
  });

  test("ERC-20 to ETH, exact out: unwraps exactly the amount bought", () => {
    const q = quote(USDC, NATIVE_TOKEN, false);
    const { value, decoded } = decodeSwap(q);
    expect(value).toBe(0n);
    expect(decoded).toEqual([
      { c: 0x01, swap: [router, 2_000n, 1_005n, encodeReversedPath(q.hops), true, []] },
      { c: 0x0c, wrap: [sender, 2_000n] },
    ]);
  });
});

describe("approvals", () => {
  const NOW = 1_700_000_000n;
  /** A chain that answers the two allowance reads. */
  /** A chain that answers the two allowance reads, and checks who and what each asks about. */
  const chain = (toPermit2: bigint, permitted: bigint, expiration: number) =>
    ({
      readContract: async ({ address, args }: { address: Address; args: Address[] }) => {
        if (address === PERMIT2) {
          // Permit2.allowance(user, token, spender): this account, the input token, the router.
          expect(args).toEqual([ACCOUNT, USDC, ROUTER]);
          return [permitted, expiration, 0];
        }
        // token.allowance(owner, spender): this account to Permit2.
        expect(address).toBe(USDC);
        expect(args).toEqual([ACCOUNT, PERMIT2]);
        return toPermit2;
      },
    }) as unknown as PublicClient;
  const approvals = (client: PublicClient, token: Address = USDC) =>
    directApprovals(client, mainnet, {
      account: ACCOUNT,
      token,
      amount: 1_000n,
      deadline: NOW + 1_800n,
      now: NOW,
    }).then((steps) => steps.map((s) => decodeStep(mainnet, s)));

  test("a first swap approves Permit2, then lets the router take exactly the amount", async () => {
    expect(await approvals(chain(0n, 0n, 0))).toEqual([
      { kind: "erc20Approve", token: USDC, spender: PERMIT2, amount: maxUint256 },
      {
        kind: "permit2Approve",
        token: USDC,
        spender: ROUTER,
        amount: 1_000n,
        expiration: Number(NOW + PERMIT_SECONDS),
      },
    ]);
  });

  test("a too-small allowance is reset to zero first", async () => {
    const kinds = (await approvals(chain(5n, 0n, 0))).map((d) =>
      d.kind === "erc20Approve" ? `approve ${d.amount}` : d.kind,
    );
    expect(kinds).toEqual(["approve 0", `approve ${maxUint256}`, "permit2Approve"]);
  });

  test("a Permit2 allowance that ends before the deadline is renewed", async () => {
    const steps = await approvals(chain(maxUint256, 5_000n, Number(NOW + 1_800n)));
    expect(steps.map((d) => d.kind)).toEqual(["permit2Approve"]);
  });

  test("nothing is needed when both allowances cover the swap, or the input is ETH", async () => {
    expect(await approvals(chain(maxUint256, 1_000n, Number(NOW + 86_400n)))).toEqual([]);
    expect(await approvals(chain(0n, 0n, 0), NATIVE_TOKEN)).toEqual([]);
  });
});
