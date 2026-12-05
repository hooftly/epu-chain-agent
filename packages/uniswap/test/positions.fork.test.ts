import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activateProfile } from "@epu-chain/chain";
import { type Address, ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  keccak256,
  maxUint160,
  maxUint256,
  type PublicClient,
  parseAbi,
  parseAbiParameters,
  parseEther,
  parseUnits,
  toHex,
  zeroAddress,
} from "viem";
import {
  amountsForLiquidity,
  liquidityForAmounts,
  nearestUsableTick,
  sqrtRatioAtTick,
} from "../src/liquidity.ts";
import { findV4Pools, v3Positions, v4PoolId, v4Positions } from "../src/positions.ts";

// Local only: load the private RPC file in the same shell, e.g.
//   set -a; . <rpc file>; set +a; bun test positions.fork
// The URL is handed to anvil and never printed. Positions are minted here with plain calls from
// an impersonated fresh account, so this tests only the reads.
const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
const u = mainnet.uniswap;
const token = (symbol: string) =>
  mainnet.tokens.find((t) => t.symbol === symbol)?.address as Address;
const WETH = token("WETH");
const USDC = token("USDC");
const OWNER = "0x00000000000000000000000000000000000a11ce" as Address;
const ERC20 = parseAbi([
  "function approve(address, uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const NPM = parseAbi([
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);
const POOL = parseAbi([
  "function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)",
]);
const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)"));

describe.skipIf(!upstream || !anvil)("liquidity positions (anvil fork of mainnet)", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let client: PublicClient;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3_600);

  const rpc = async (method: string, params: unknown[]) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message ?? "failed"}`);
    return body.result;
  };
  /** Send a call as OWNER and return the token ID of any NFT it minted to OWNER. */
  const send = async (to: Address, data: Hex, value = 0n): Promise<bigint | null> => {
    const hash = (await rpc("eth_sendTransaction", [
      { from: OWNER, to, data, value: toHex(value) },
    ])) as Hex;
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    const minted = receipt.logs.find(
      (l) => l.topics[0] === TRANSFER && l.topics.length === 4 && BigInt(l.topics[1] ?? 1) === 0n,
    );
    return minted ? BigInt(minted.topics[3] as Hex) : null;
  };

  let v3Id: bigint;
  let v4Id: bigint;
  let v4Liquidity: bigint;
  let v4Range: { lower: number; upper: number };

  beforeAll(async () => {
    proc = Bun.spawn(
      [anvil as string, "--port", String(port), "--silent", "--fork-url", upstream as string],
      { stdout: "ignore", stderr: "ignore" },
    );
    for (let i = 0; i < 300; i++) {
      try {
        client = (await activateProfile({ ...mainnet, id: "fork" }, url, { timeoutMs: 30_000 }))
          .client;
        break;
      } catch {
        await Bun.sleep(100);
      }
    }
    await rpc("anvil_impersonateAccount", [OWNER]);
    await rpc("anvil_setBalance", [OWNER, toHex(parseEther("100"))]);
    // 100,000 USDC (balance mapping slot 9) and 5 WETH (slot 3).
    for (const [t, slot, amount] of [
      [USDC, 9n, parseUnits("100000", 6)],
      [WETH, 3n, parseEther("5")],
    ] as const) {
      const key = keccak256(
        encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [OWNER, slot]),
      );
      await rpc("anvil_setStorageAt", [t, key, toHex(amount, { size: 32 })]);
    }

    // A v3 USDC/WETH 0.05% position around the current price.
    const v3Pool = "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640" as Address;
    const [, tick] = await client.readContract({
      address: v3Pool,
      abi: POOL,
      functionName: "slot0",
    });
    for (const t of [USDC, WETH]) {
      const data = encodeFunctionData({
        abi: ERC20,
        functionName: "approve",
        args: [u.v3PositionManager, maxUint256],
      });
      await send(t, data);
    }
    v3Id = (await send(
      u.v3PositionManager,
      encodeFunctionData({
        abi: NPM,
        functionName: "mint",
        args: [
          {
            token0: USDC,
            token1: WETH,
            fee: 500,
            tickLower: nearestUsableTick(tick - 600, 10),
            tickUpper: nearestUsableTick(tick + 600, 10),
            amount0Desired: parseUnits("3000", 6),
            amount1Desired: parseEther("1"),
            amount0Min: 0n,
            amount1Min: 0n,
            recipient: OWNER,
            deadline,
          },
        ],
      }),
    )) as bigint;

    // A v4 ETH/USDC 0.05% position: MINT_POSITION, SETTLE_PAIR, SWEEP the unused ETH.
    const pools = await findV4Pools(client, mainnet, NATIVE_TOKEN, USDC);
    const pool = pools.find((p) => p.key.fee === 500);
    if (!pool) throw new Error("no v4 ETH/USDC 0.05% pool");
    v4Range = {
      lower: nearestUsableTick(pool.tick - 500, 10),
      upper: nearestUsableTick(pool.tick + 500, 10),
    };
    const [sa, sb] = [sqrtRatioAtTick(v4Range.lower), sqrtRatioAtTick(v4Range.upper)];
    v4Liquidity = liquidityForAmounts(
      pool.sqrtPriceX96,
      sa,
      sb,
      parseEther("1"),
      parseUnits("5000", 6),
    );
    const need = amountsForLiquidity(pool.sqrtPriceX96, sa, sb, v4Liquidity);
    const max0 = need.amount0 + need.amount0 / 100n;
    const max1 = need.amount1 + need.amount1 / 100n;
    await send(
      USDC,
      encodeFunctionData({ abi: ERC20, functionName: "approve", args: [u.permit2, maxUint256] }),
    );
    await send(
      u.permit2,
      encodeFunctionData({
        abi: parseAbi(["function approve(address, address, uint160, uint48)"]),
        functionName: "approve",
        args: [USDC, u.v4PositionManager as Address, maxUint160, 2 ** 47],
      }),
    );
    const params = [
      encodeAbiParameters(
        parseAbiParameters(
          "(address,address,uint24,int24,address), int24, int24, uint256, uint128, uint128, address, bytes",
        ),
        [
          [pool.key.currency0, pool.key.currency1, pool.key.fee, pool.key.tickSpacing, zeroAddress],
          v4Range.lower,
          v4Range.upper,
          v4Liquidity,
          max0,
          max1,
          OWNER,
          "0x",
        ],
      ),
      encodeAbiParameters(parseAbiParameters("address, address"), [
        pool.key.currency0,
        pool.key.currency1,
      ]),
      encodeAbiParameters(parseAbiParameters("address, address"), [zeroAddress, OWNER]),
    ];
    const unlock = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), [
      concatHex(["0x02", "0x0d", "0x14"]),
      params,
    ]);
    v4Id = (await send(
      u.v4PositionManager as Address,
      encodeFunctionData({
        abi: parseAbi(["function modifyLiquidities(bytes, uint256) payable"]),
        functionName: "modifyLiquidities",
        args: [unlock, deadline],
      }),
      max0,
    )) as bigint;
  }, 120_000);

  afterAll(() => {
    proc?.kill();
  });

  test("finds the v4 pools without hooks for ETH and USDC", async () => {
    const pools = await findV4Pools(client, mainnet, NATIVE_TOKEN, USDC);
    expect(pools.map((p) => p.key.fee).sort((a, b) => a - b)).toEqual(
      expect.arrayContaining([500, 3_000]),
    );
    for (const p of pools) {
      expect(p.key.currency0).toBe(zeroAddress);
      expect(p.key.hooks).toBe(zeroAddress);
      expect(p.id).toBe(v4PoolId(p.key));
      expect([p.decimals0, p.decimals1]).toEqual([18, 6]);
    }
    // WETH pools are different pools, and a token paired with itself has none.
    const weth = await findV4Pools(client, mainnet, WETH, USDC);
    expect(weth.every((p) => !pools.some((q) => q.id === p.id))).toBe(true);
    expect(await findV4Pools(client, mainnet, USDC, USDC)).toEqual([]);
  }, 60_000);

  test("lists the v3 position with its amounts, in range and without fees yet", async () => {
    const { positions, owned, closed } = await v3Positions(client, mainnet, OWNER);
    expect(owned).toBe(1);
    expect(closed).toBe(0);
    const [p] = positions;
    expect(p).toMatchObject({
      version: "v3",
      tokenId: v3Id,
      pool: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      token0: USDC,
      token1: WETH,
      decimals0: 6,
      decimals1: 18,
      fee: 500,
      tickSpacing: 10,
      hooks: null,
      inRange: true,
      fees0: 0n,
      fees1: 0n,
    });
    // One side is fully used; the other is used up to the price's ratio.
    const usdcUsed = p?.amount0 ?? 0n;
    const wethUsed = p?.amount1 ?? 0n;
    expect(usdcUsed).toBeLessThanOrEqual(parseUnits("3000", 6));
    expect(wethUsed).toBeLessThanOrEqual(parseEther("1"));
    expect(usdcUsed > parseUnits("2999", 6) || wethUsed > parseEther("0.999")).toBe(true);
  }, 60_000);

  test("lists a v4 position by ID, with its range and amounts, and drops IDs it does not own", async () => {
    const { positions, notOwned, closed } = await v4Positions(client, mainnet, OWNER, [
      v4Id,
      1_000n,
    ]);
    expect(notOwned).toEqual([1_000n]);
    expect(closed).toBe(0);
    const [p] = positions;
    expect(p).toMatchObject({
      version: "v4",
      tokenId: v4Id,
      token0: zeroAddress,
      token1: USDC,
      fee: 500,
      tickSpacing: 10,
      hooks: null,
      tickLower: v4Range.lower,
      tickUpper: v4Range.upper,
      liquidity: v4Liquidity,
      inRange: true,
      fees0: 0n,
      fees1: 0n,
    });
    // Minted from 1 ETH and up to 5,000 USDC: the ETH side is the limit.
    expect(p?.amount0).toBeGreaterThan(parseEther("0.999"));
    expect(p?.amount0).toBeLessThanOrEqual(parseEther("1"));
  }, 60_000);

  test("a swap through the v4 pool earns the position fees", async () => {
    // Swap 2 ETH for USDC through the v4 pool with the Universal Router (V4_SWAP).
    const pool = (await findV4Pools(client, mainnet, NATIVE_TOKEN, USDC)).find(
      (x) => x.key.fee === 500,
    );
    if (!pool) throw new Error("no pool");
    const amountIn = parseEther("2");
    const swapParams = encodeAbiParameters(
      parseAbiParameters(
        "((address,address,uint24,int24,address) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum, bytes hookData)",
      ),
      [
        {
          poolKey: [pool.key.currency0, pool.key.currency1, 500, 10, zeroAddress],
          zeroForOne: true,
          amountIn,
          amountOutMinimum: 0n,
          hookData: "0x",
        },
      ],
    );
    const settle = encodeAbiParameters(parseAbiParameters("address, uint256"), [
      zeroAddress,
      amountIn,
    ]);
    const take = encodeAbiParameters(parseAbiParameters("address, uint256"), [USDC, 0n]);
    // SWAP_EXACT_IN_SINGLE (0x06), SETTLE_ALL (0x0c), TAKE_ALL (0x0f).
    const v4Input = encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), [
      "0x060c0f",
      [swapParams, settle, take],
    ]);
    await send(
      u.universalRouter.address,
      encodeFunctionData({
        abi: parseAbi(["function execute(bytes, bytes[], uint256) payable"]),
        functionName: "execute",
        args: ["0x10", [v4Input], deadline],
      }),
      amountIn,
    );
    const { positions } = await v4Positions(client, mainnet, OWNER, [v4Id]);
    // A 0.05% fee on 2 ETH is 0.001 ETH, shared with the pool's other in-range liquidity.
    expect(positions[0]?.fees0).toBeGreaterThan(0n);
    expect(positions[0]?.fees0).toBeLessThan(parseEther("0.001"));
    expect(positions[0]?.fees1).toBe(0n);
  }, 60_000);
});
