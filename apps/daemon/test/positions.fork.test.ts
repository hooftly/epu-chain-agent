import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile, type ChartSpec, NATIVE_TOKEN } from "@epu-chain/shared";
import {
  amountsForLiquidity,
  findV4Pools,
  liquidityForAmounts,
  nearestUsableTick,
  sqrtRatioAtTick,
} from "@epu-chain/uniswap";
import {
  concatHex,
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  maxUint160,
  maxUint256,
  parseAbi,
  parseAbiParameters,
  parseEther,
  parseUnits,
  toHex,
  zeroAddress,
} from "viem";
import { mainnet as viemMainnet } from "viem/chains";
import { callTool } from "../src/mcp/registry.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

// Local only: needs ETH_MAINNET and anvil. The URL is handed to anvil and never printed.
// Positions are minted to the daemon's account from an impersonated funder, so this tests the
// reads, the tools and the owner routes, not the liquidity actions.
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
const FUNDER = "0x00000000000000000000000000000000000f0bde" as Address;
const ERC20 = parseAbi(["function approve(address, uint256) returns (bool)"]);
const NPM = parseAbi([
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
]);
const POOL = parseAbi([
  "function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)",
]);
const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)"));

describe.skipIf(!upstream || !anvil)("liquidity position tools on an anvil fork", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  const client = createPublicClient({ chain: viemMainnet, transport: http(url) });
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3_600);
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let h: Harness;
  let account: Address;
  let owner: string;
  let ctx: { app: Harness["app"]; sessionId: string; conversationId: string };
  let v3Id: bigint;
  let v4Id: bigint;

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
  /** Send a call as FUNDER and return the ID of any NFT it minted. */
  const send = async (to: Address, data: Hex, value = 0n): Promise<bigint | null> => {
    const hash = (await rpc("eth_sendTransaction", [
      { from: FUNDER, to, data, value: toHex(value) },
    ])) as Hex;
    const receipt = await client.waitForTransactionReceipt({ hash });
    expect(receipt.status).toBe("success");
    const minted = receipt.logs.find(
      (l) => l.topics[0] === TRANSFER && l.topics.length === 4 && BigInt(l.topics[1] ?? 1) === 0n,
    );
    return minted ? BigInt(minted.topics[3] as Hex) : null;
  };
  const call = async (name: string, args: unknown) => {
    const out = await callTool(ctx, TOOLS, name, args);
    if (!out.ok) throw new Error(`${name}: ${out.text}`);
    return out.record.data as Record<string, unknown>;
  };
  type View = {
    version: string;
    id: string;
    pair: string;
    inRange: boolean;
    priceLower: number;
    priceUpper: number;
    price: number;
    valueUsd: number | null;
    feesUsd: number | null;
  };

  beforeAll(async () => {
    proc = Bun.spawn(
      [anvil as string, "--port", String(port), "--silent", "--fork-url", upstream as string],
      { stdout: "ignore", stderr: "ignore" },
    );
    for (let i = 0; i < 300; i++) {
      const ok = await rpc("eth_chainId", []).catch(() => null);
      if (ok) break;
      await Bun.sleep(100);
    }
    h = await startDaemon();
    const setup = await h.app.wallet.setup({
      mode: "create",
      name: "fork",
      password: PASSWORD,
      forkOnly: true,
    });
    account = setup.address;
    const login = await h.call("POST", "/api/owner/login", { body: { password: PASSWORD } });
    owner = ((await login.json()) as { ownerToken: string }).ownerToken;
    await h.app.wallet.vault().set("rpc.mainnet-fork", url);
    await h.app.wallet.vault().set("rpc.mainnet", upstream as string);
    await h.app.activate("mainnet-fork", "ui");
    const s = h.app.openSession("conv-lp");
    ctx = { app: h.app, sessionId: s.sessionId, conversationId: "conv-lp" };

    // Fund the impersonated FUNDER: ETH, 100,000 USDC (slot 9) and 5 WETH (slot 3).
    await rpc("anvil_impersonateAccount", [FUNDER]);
    await rpc("anvil_setBalance", [FUNDER, toHex(parseEther("100"))]);
    for (const [t, slot, amount] of [
      [USDC, 9n, parseUnits("100000", 6)],
      [WETH, 3n, parseEther("5")],
    ] as const) {
      const key = keccak256(
        encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [FUNDER, slot]),
      );
      await rpc("anvil_setStorageAt", [t, key, toHex(amount, { size: 32 })]);
    }
    for (const spender of [u.v3PositionManager, u.permit2]) {
      for (const t of [USDC, WETH]) {
        await send(
          t,
          encodeFunctionData({ abi: ERC20, functionName: "approve", args: [spender, maxUint256] }),
        );
      }
    }
    await send(
      u.permit2,
      encodeFunctionData({
        abi: parseAbi(["function approve(address, address, uint160, uint48)"]),
        functionName: "approve",
        args: [USDC, u.v4PositionManager as Address, maxUint160, 2 ** 47],
      }),
    );

    // A v3 USDC/WETH 0.05% position around the price, minted to the daemon's account.
    const [, tick] = await client.readContract({
      address: "0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      abi: POOL,
      functionName: "slot0",
    });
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
            recipient: account,
            deadline,
          },
        ],
      }),
    )) as bigint;

    // A v4 ETH/USDC 0.05% position above the price (all ETH, out of range), owned by the account.
    const pool = (await findV4Pools(client, mainnet, NATIVE_TOKEN, USDC)).find(
      (p) => p.key.fee === 500,
    );
    if (!pool) throw new Error("no v4 ETH/USDC 0.05% pool");
    const lower = nearestUsableTick(pool.tick + 200, 10);
    const upper = nearestUsableTick(pool.tick + 1_200, 10);
    const [sa, sb] = [sqrtRatioAtTick(lower), sqrtRatioAtTick(upper)];
    const liquidity = liquidityForAmounts(pool.sqrtPriceX96, sa, sb, parseEther("1"), 0n);
    const need = amountsForLiquidity(pool.sqrtPriceX96, sa, sb, liquidity);
    const max0 = need.amount0 + need.amount0 / 100n + 1n;
    const params = [
      encodeAbiParameters(
        parseAbiParameters(
          "(address,address,uint24,int24,address), int24, int24, uint256, uint128, uint128, address, bytes",
        ),
        [
          [pool.key.currency0, pool.key.currency1, pool.key.fee, pool.key.tickSpacing, zeroAddress],
          lower,
          upper,
          liquidity,
          max0,
          need.amount1 + 1n,
          account,
          "0x",
        ],
      ),
      encodeAbiParameters(parseAbiParameters("address, address"), [
        pool.key.currency0,
        pool.key.currency1,
      ]),
      encodeAbiParameters(parseAbiParameters("address, address"), [zeroAddress, FUNDER]),
    ];
    v4Id = (await send(
      u.v4PositionManager as Address,
      encodeFunctionData({
        abi: parseAbi(["function modifyLiquidities(bytes, uint256) payable"]),
        functionName: "modifyLiquidities",
        args: [
          encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), [
            concatHex(["0x02", "0x0d", "0x14"]),
            params,
          ]),
          deadline,
        ],
      }),
      max0,
    )) as bigint;
  }, 180_000);

  afterAll(async () => {
    await h?.cleanup();
    proc?.kill();
  });

  test("get_positions lists the v3 position, and a v4 one only when named", async () => {
    const before = await call("get_positions", {});
    const listed = before.positions as View[];
    expect(listed.map((p) => `${p.version}#${p.id}`)).toEqual([`v3#${v3Id}`]);
    const [v3] = listed;
    expect(v3).toMatchObject({ pair: "WETH/USDC", inRange: true });
    expect(v3?.priceLower).toBeLessThan(v3?.price as number);
    expect(v3?.price).toBeLessThan(v3?.priceUpper as number);
    // Roughly 3,000 USDC and 1 WETH went in; the value is in the thousands of dollars.
    expect(v3?.valueUsd).toBeGreaterThan(1_000);

    const named = await call("get_positions", { v4Ids: [String(v4Id)] });
    const v4 = (named.positions as View[]).find((p) => p.version === "v4");
    expect(v4).toMatchObject({ id: String(v4Id), pair: "ETH/USDC", inRange: false });
    expect(v4?.priceLower).toBeGreaterThan(v4?.price as number);
    expect(v4?.valueUsd).toBeGreaterThan(100);
    // Naming an ID reads it without saving it.
    expect(named.savedV4).toEqual([]);
    expect(((await call("get_positions", {})).positions as View[]).length).toBe(1);
  }, 120_000);

  test("the owner saves a v4 ID the account owns, and only such an ID", async () => {
    const refused = await h.call("PUT", "/api/owner/positions/v4", {
      token: owner,
      body: { ids: ["1"] },
    });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("does not own v4 position 1");

    const saved = await h.call("PUT", "/api/owner/positions/v4", {
      token: owner,
      body: { ids: [String(v4Id)] },
    });
    expect(saved.status).toBe(200);
    const view = (await (await h.call("GET", "/api/owner/positions", { token: owner })).json()) as {
      positions: View[];
      savedV4: string[];
    };
    expect(view.savedV4).toEqual([String(v4Id)]);
    expect(view.positions.map((p) => p.version).sort()).toEqual(["v3", "v4"]);
  }, 120_000);

  test("the portfolio total includes the positions", async () => {
    const p = await call("get_portfolio", {});
    const { walletUsd, positionsUsd, positionCount, totalUsd } = p as {
      walletUsd: number;
      positionsUsd: number;
      positionCount: number;
      totalUsd: number;
    };
    expect(positionCount).toBe(2);
    expect(positionsUsd).toBeGreaterThan(1_000);
    expect(totalUsd).toBeCloseTo(walletUsd + positionsUsd, 4);
  }, 120_000);

  test("find_pools lists v4 pools without hooks", async () => {
    const r = await call("find_pools", { tokenA: "ETH", tokenB: "USDC" });
    const v4 = r.v4Pools as { feePct: number; tickSpacing: number; id: string }[];
    expect(v4.map((p) => p.feePct)).toContain(0.05);
    expect(v4.find((p) => p.feePct === 0.05)?.tickSpacing).toBe(10);
  }, 120_000);

  test("show_chart draws a position's range against the price", async () => {
    const chart = (await call("show_chart", {
      kind: "position_range",
      params: { version: "v3", positionId: String(v3Id), window: "1h" },
    })) as unknown as ChartSpec;
    expect(chart.kind).toBe("position_range");
    expect(chart.title).toContain("in range");
    const marks = Object.fromEntries((chart.marks ?? []).map((m) => [m.label, m.y]));
    expect(marks.min).toBeLessThan(marks.now as number);
    expect(marks.now).toBeLessThan(marks.max as number);
    expect(chart.series[0]?.points.length).toBeGreaterThan(1);
  }, 180_000);
});
