import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import { deepest, poolToken, priceFromSqrt, priceFromTick, type V3Pool } from "../src/onchain.ts";

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);

describe("price math", () => {
  test("sqrtPriceX96 of 2^96 is a price of 1 before decimals", () => {
    expect(priceFromSqrt(2n ** 96n, 18, 18)).toBe(1);
    expect(priceFromSqrt(2n ** 97n, 18, 18)).toBe(4);
  });

  test("decimals shift the price: USDC (6) per WETH (18)", () => {
    // token0 = USDC, token1 = WETH. 1 WETH = 3000 USDC means 1 USDC = 1/3000 WETH:
    // raw token1 per raw token0 = (1/3000) * 1e18 / 1e6.
    const raw = (1 / 3000) * 1e12;
    const sqrt = BigInt(Math.floor(Math.sqrt(raw) * 2 ** 96));
    const wethPerUsdc = priceFromSqrt(sqrt, 6, 18);
    expect(1 / wethPerUsdc).toBeCloseTo(3000, 3);
  });

  test("tick and sqrt prices agree", () => {
    for (const tick of [-200_000, -1, 0, 1, 195_000]) {
      const sqrt = BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 96));
      expect(priceFromSqrt(sqrt, 6, 18) / priceFromTick(tick, 6, 18)).toBeCloseTo(1, 6);
    }
  });
});

describe("pool helpers", () => {
  test("native ETH looks up the wrapped token's pools", () => {
    expect(poolToken(mainnet, NATIVE_TOKEN)).toBe(mainnet.wrappedNative);
    expect(poolToken(mainnet, mainnet.referenceStable)).toBe(mainnet.referenceStable);
  });

  test("deepest picks the most in-range liquidity", () => {
    const pool = (fee: number, liquidity: bigint) => ({ fee, liquidity }) as V3Pool;
    expect(deepest([])).toBeNull();
    expect(deepest([pool(500, 5n), pool(3000, 9n), pool(100, 1n)])?.fee).toBe(3000);
  });
});
