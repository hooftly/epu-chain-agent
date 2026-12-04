import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  type Hex,
  maxUint256,
  type PublicClient,
  parseAbi,
  TimeoutError,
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
  MSG_SENDER,
  maximumInFor,
  minimumOutFor,
  noQuoteError,
  type PathQuote,
  PERMIT_SECONDS,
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

describe("when no path quotes", () => {
  const abi = parseAbi([
    "function quoteExactInput(bytes path, uint256 amountIn) view returns (uint256)",
  ]);
  const reverted = () =>
    new BaseError("call failed", {
      cause: new ContractFunctionRevertedError({
        abi,
        functionName: "quoteExactInput",
        data: "0x",
      }),
    });
  const secret = "http://127.0.0.1:9/secret-key";

  test("every path reverting means no route can fill the amount", () => {
    const e = noQuoteError([reverted(), reverted()]);
    expect(e.code).toBe("UnavailableOnChain");
    expect(e.message).toContain("no Uniswap v3 route");
  });

  test("a call that never answered is the RPC's failure, and its URL is not repeated", () => {
    const timeout = new BaseError("call failed", {
      cause: new TimeoutError({ body: {}, url: secret }),
    });
    const e = noQuoteError([timeout, timeout]);
    expect(e.code).toBe("UpstreamError");
    expect(e.message).toContain("took too long");
    expect(JSON.stringify(e)).not.toContain("secret-key");
    expect(noQuoteError([reverted(), new Error("socket hang up")]).message).toContain(
      "could not answer",
    );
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

  test("ETH to ERC-20, exact in: the router wraps the ETH sent and pays", () => {
    const { value, decoded } = decodeSwap(quote(NATIVE_TOKEN, USDC, true));
    expect(value).toBe(1_000n);
    expect(decoded).toEqual([
      { c: 0x0b, wrap: [router, 1_000n] },
      { c: 0x00, swap: [sender, 1_000n, 1_990n, path, false, []] },
    ]);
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
  const chain = (toPermit2: bigint, permitted: bigint, expiration: number) =>
    ({
      readContract: async ({ address }: { address: Address }) =>
        address === PERMIT2 ? [permitted, expiration, 0] : toPermit2,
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
