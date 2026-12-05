import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile, isAppError, type TxRequest } from "@epu-chain/shared";
import fc from "fast-check";
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  parseAbi,
  zeroAddress,
} from "viem";
import { decodeStep } from "../src/decode.ts";
import {
  amountsForLiquidity,
  maxAmountsForLiquidity,
  minAmountsForDesired,
  minAmountsForLiquidity,
  sqrtPriceBounds,
  sqrtRatioAtTick,
} from "../src/liquidity.ts";
import {
  V3_NPM_WRITE_ABI,
  V4_ACTIONS,
  V4_PARAMS,
  V4_POSM_WRITE_ABI,
  V4_UNLOCK,
  v3IncreaseData,
  v3MintData,
  v3RemoveData,
  v4IncreaseData,
  v4MintData,
  v4RemoveData,
} from "../src/lp.ts";
import type { PoolKey } from "../src/positions.ts";

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
const NPM = mainnet.uniswap.v3PositionManager;
const POSM = mainnet.uniswap.v4PositionManager as Address;
const ME = getAddress("0x00000000000000000000000000000000000000a1");
const THEM = getAddress("0x00000000000000000000000000000000000000b2");
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const deadline = 2_000_000_000n;

const tx = (to: Address, data: Hex, value = 0n): TxRequest => ({
  to,
  from: ME,
  data,
  value,
  chainId: 1,
});

function refused(t: TxRequest, why: RegExp) {
  let error: unknown;
  try {
    decodeStep(mainnet, t);
  } catch (e) {
    error = e;
  }
  expect(isAppError(error) && error.code === "UnknownCall").toBe(true);
  expect((error as Error).message).toMatch(why);
}

const ethUsdc: PoolKey = {
  currency0: zeroAddress,
  currency1: USDC,
  fee: 500,
  tickSpacing: 10,
  hooks: zeroAddress,
};
const usdcWeth: PoolKey = { ...ethUsdc, currency0: USDC, currency1: WETH };

describe("v3 position manager calls", () => {
  const mint = {
    token0: USDC,
    token1: WETH,
    fee: 500,
    tickLower: -200_000,
    tickUpper: -190_000,
    amount0Desired: 10n,
    amount1Desired: 20n,
    amount0Min: 1n,
    amount1Min: 2n,
    recipient: ME,
    deadline,
  };

  test("mint, increase, remove and collect decode with their recipients", () => {
    expect(decodeStep(mainnet, tx(NPM, v3MintData(mint)))).toMatchObject({
      kind: "liquidity",
      version: "v3",
      op: "open",
      tokenId: null,
      token0: USDC,
      token1: WETH,
      recipients: [ME],
    });
    const increase = v3IncreaseData({
      tokenId: 7n,
      amount0Desired: 1n,
      amount1Desired: 1n,
      amount0Min: 0n,
      amount1Min: 0n,
      deadline,
    });
    expect(decodeStep(mainnet, tx(NPM, increase))).toMatchObject({
      op: "add",
      tokenId: 7n,
      recipients: [],
    });
    const remove = { tokenId: 7n, amount0Min: 0n, amount1Min: 0n, recipient: ME, deadline };
    expect(decodeStep(mainnet, tx(NPM, v3RemoveData({ ...remove, liquidity: 5n })))).toMatchObject({
      op: "remove",
      tokenId: 7n,
      liquidity: 5n,
      recipients: [ME],
    });
    expect(decodeStep(mainnet, tx(NPM, v3RemoveData({ ...remove, liquidity: 0n })))).toMatchObject({
      op: "collect",
      tokenId: 7n,
      recipients: [ME],
    });
    // Whoever the calldata pays is reported, for the Policy to check.
    expect(
      decodeStep(mainnet, tx(NPM, v3RemoveData({ ...remove, liquidity: 5n, recipient: THEM }))),
    ).toMatchObject({ recipients: [THEM] });
  });

  test("value, other functions and other multicalls are refused", () => {
    refused(tx(NPM, v3MintData(mint), 1n), /paid in WETH/);
    const burn = encodeFunctionData({
      abi: parseAbi(["function burn(uint256)"]),
      functionName: "burn",
      args: [7n],
    });
    refused(tx(NPM, burn), /does not decode/);
    const approve = encodeFunctionData({
      abi: parseAbi(["function approve(address, uint256)"]),
      functionName: "approve",
      args: [THEM, 7n],
    });
    refused(tx(NPM, approve), /does not decode/);
    const collect = (tokenId: bigint) =>
      encodeFunctionData({
        abi: V3_NPM_WRITE_ABI,
        functionName: "collect",
        args: [{ tokenId, recipient: ME, amount0Max: 1n, amount1Max: 1n }],
      });
    const decrease = (tokenId: bigint) =>
      encodeFunctionData({
        abi: V3_NPM_WRITE_ABI,
        functionName: "decreaseLiquidity",
        args: [{ tokenId, liquidity: 1n, amount0Min: 0n, amount1Min: 0n, deadline }],
      });
    const multicall = (calls: Hex[]) =>
      encodeFunctionData({ abi: V3_NPM_WRITE_ABI, functionName: "multicall", args: [calls] });
    refused(tx(NPM, multicall([collect(7n), decrease(7n)])), /decrease then a collect/);
    refused(tx(NPM, multicall([decrease(7n), collect(7n), collect(7n)])), /decrease then/);
    refused(tx(NPM, multicall([decrease(7n), collect(8n)])), /different positions/);
    refused(tx(NPM, multicall([decrease(7n), v3MintData(mint)])), /decrease then a collect/);
    refused(tx(NPM, `${v3MintData(mint)}00`), /canonical/);
  });
});

describe("v4 PositionManager calls", () => {
  const mint = (key: PoolKey, owner = ME) =>
    v4MintData({
      key,
      tickLower: -10,
      tickUpper: 10,
      liquidity: 100n,
      amount0Max: 5n,
      amount1Max: 6n,
      owner,
      deadline,
    });

  test("a mint paying ETH sweeps the rest back, and its recipients are reported", () => {
    const m = mint(ethUsdc);
    expect(m.value).toBe(5n);
    expect(decodeStep(mainnet, tx(POSM, m.data, m.value))).toMatchObject({
      kind: "liquidity",
      version: "v4",
      op: "open",
      tokenId: null,
      token0: zeroAddress,
      token1: USDC,
      hooks: zeroAddress,
      liquidity: 100n,
      recipients: [ME, ME],
      value: 5n,
    });
    const erc20 = mint(usdcWeth, THEM);
    expect(erc20.value).toBe(0n);
    expect(decodeStep(mainnet, tx(POSM, erc20.data))).toMatchObject({ recipients: [THEM] });
  });

  test("increase, remove and collect decode", () => {
    const add = v4IncreaseData({
      key: ethUsdc,
      tokenId: 9n,
      liquidity: 1n,
      amount0Max: 3n,
      amount1Max: 4n,
      owner: ME,
      deadline,
    });
    expect(decodeStep(mainnet, tx(POSM, add.data, add.value))).toMatchObject({
      op: "add",
      tokenId: 9n,
      token0: zeroAddress,
      token1: USDC,
      recipients: [ME, ME],
    });
    const remove = (liquidity: bigint, recipient = ME) =>
      v4RemoveData({
        key: usdcWeth,
        tokenId: 9n,
        liquidity,
        amount0Min: 0n,
        amount1Min: 0n,
        recipient,
        deadline,
      });
    expect(decodeStep(mainnet, tx(POSM, remove(5n)))).toMatchObject({
      op: "remove",
      tokenId: 9n,
      token0: USDC,
      token1: WETH,
      recipients: [ME],
    });
    expect(decodeStep(mainnet, tx(POSM, remove(0n, THEM)))).toMatchObject({
      op: "collect",
      recipients: [THEM],
    });
  });

  const unlock = (actions: [number, Hex][]) =>
    encodeFunctionData({
      abi: V4_POSM_WRITE_ABI,
      functionName: "modifyLiquidities",
      args: [
        encodeAbiParameters(V4_UNLOCK, [
          concatHex(actions.map(([a]) => `0x${a.toString(16).padStart(2, "0")}` as Hex)),
          actions.map(([, p]) => p),
        ]),
        deadline,
      ],
    });
  const mintParams = (key: PoolKey, hookData: Hex = "0x") =>
    encodeAbiParameters(V4_PARAMS[V4_ACTIONS.MINT_POSITION], [
      key,
      -10,
      10,
      1n,
      1n,
      1n,
      ME,
      hookData,
    ]);
  const pair = (a: Address, b: Address) =>
    encodeAbiParameters(V4_PARAMS[V4_ACTIONS.SETTLE_PAIR], [a, b]);
  const sweep = encodeAbiParameters(V4_PARAMS[V4_ACTIONS.SWEEP], [zeroAddress, ME]);

  test("other shapes, hook data, wrong currencies and stray value or sweeps are refused", () => {
    const settle = pair(USDC, WETH);
    refused(tx(POSM, unlock([[V4_ACTIONS.MINT_POSITION, mintParams(usdcWeth)]])), /not a shape/);
    // BURN_POSITION (0x03) is never built.
    refused(tx(POSM, unlock([[0x03, mintParams(usdcWeth)]])), /0x3 is not allowed/);
    refused(
      tx(
        POSM,
        unlock([
          [V4_ACTIONS.MINT_POSITION, mintParams(usdcWeth, "0x01")],
          [V4_ACTIONS.SETTLE_PAIR, settle],
        ]),
      ),
      /hook data/,
    );
    refused(
      tx(
        POSM,
        unlock([
          [V4_ACTIONS.MINT_POSITION, mintParams(usdcWeth)],
          [V4_ACTIONS.SETTLE_PAIR, pair(USDC, THEM)],
        ]),
      ),
      /settled currencies/,
    );
    const plain = unlock([
      [V4_ACTIONS.MINT_POSITION, mintParams(usdcWeth)],
      [V4_ACTIONS.SETTLE_PAIR, settle],
    ]);
    refused(tx(POSM, plain, 1n), /carries value/);
    refused(
      tx(
        POSM,
        unlock([
          [V4_ACTIONS.MINT_POSITION, mintParams(usdcWeth)],
          [V4_ACTIONS.SETTLE_PAIR, settle],
          [V4_ACTIONS.SWEEP, sweep],
        ]),
      ),
      /carries value or sweeps/,
    );
    // An ETH mint without the sweep would leave the change in the PositionManager.
    refused(
      tx(
        POSM,
        unlock([
          [V4_ACTIONS.MINT_POSITION, mintParams(ethUsdc)],
          [V4_ACTIONS.SETTLE_PAIR, pair(zeroAddress, USDC)],
        ]),
        5n,
      ),
      /must sweep/,
    );
    refused(tx(POSM, `${plain}00`), /canonical/);
  });
});

describe("slippage bounds", () => {
  const tick = fc.integer({ min: -400_000, max: 400_000 });
  const liquidity = fc.bigInt({ min: 1n, max: 10n ** 24n });
  const bps = fc.integer({ min: 0, max: 1_000 });

  test("the bounds bracket the price", () => {
    fc.assert(
      fc.property(tick, bps, (t, b) => {
        const p = sqrtRatioAtTick(t);
        const { low, high } = sqrtPriceBounds(p, b);
        expect(low <= p && p <= high).toBe(true);
        if (b === 0) expect(high - low <= 1n).toBe(true);
      }),
    );
  });

  test("maximums cover the amounts now, and minimums never exceed them", () => {
    fc.assert(
      fc.property(tick, fc.integer({ min: 1, max: 4_000 }), liquidity, bps, (t, w, l, b) => {
        const p = sqrtRatioAtTick(t);
        const [sa, sb] = [sqrtRatioAtTick(t - w), sqrtRatioAtTick(t + w)];
        const now = amountsForLiquidity(p, sa, sb, l);
        const most = maxAmountsForLiquidity(p, sa, sb, l, b);
        const least = minAmountsForLiquidity(p, sa, sb, l, b);
        expect(most.amount0 >= now.amount0 && most.amount1 >= now.amount1).toBe(true);
        expect(least.amount0 <= now.amount0 && least.amount1 <= now.amount1).toBe(true);
        const desired = minAmountsForDesired(p, sa, sb, now.amount0, now.amount1, b);
        expect(desired.amount0 <= now.amount0 && desired.amount1 <= now.amount1).toBe(true);
      }),
    );
  });
});
