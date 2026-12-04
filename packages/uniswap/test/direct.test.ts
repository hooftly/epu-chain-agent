import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile } from "@epu-chain/shared";
import { getAddress } from "viem";
import {
  bestQuote,
  candidatePaths,
  encodePath,
  encodeReversedPath,
  type Hop,
  maximumInFor,
  minimumOutFor,
  type PathQuote,
  routeString,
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
