import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activateProfile } from "@epu-chain/chain";
import { type Address, ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import type { PublicClient } from "viem";
import {
  balances,
  deepest,
  findV3Pools,
  priceHistory,
  spotPrice,
  twapPrice,
  usdPrice,
} from "../src/onchain.ts";

// Local only: load the private RPC file in the same shell, e.g.
//   set -a; . <rpc file>; set +a; bun test onchain.fork
// The URL is handed to anvil and never printed.
const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
const token = (symbol: string) =>
  mainnet.tokens.find((t) => t.symbol === symbol)?.address as Address;
const WETH = token("WETH");
const USDC = token("USDC");
const ANVIL_ACCOUNT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;

describe.skipIf(!upstream || !anvil)("onchain reads (anvil fork of mainnet)", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let client: PublicClient;

  beforeAll(async () => {
    proc = Bun.spawn(
      [anvil as string, "--port", String(port), "--silent", "--fork-url", upstream as string],
      {
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    for (let i = 0; i < 300; i++) {
      try {
        client = (await activateProfile({ ...mainnet, id: "fork" }, url, { timeoutMs: 30_000 }))
          .client;
        return;
      } catch {
        await Bun.sleep(100);
      }
    }
    throw new Error("anvil fork did not start");
  }, 60_000);

  afterAll(() => {
    proc?.kill();
  });

  test("finds the USDC/WETH pools with liquidity", async () => {
    const pools = await findV3Pools(client, mainnet, NATIVE_TOKEN as Address, USDC);
    expect(pools.map((p) => p.fee)).toEqual(expect.arrayContaining([500, 3_000]));
    for (const p of pools) {
      expect(p.token0).toBe(USDC);
      expect(p.token1).toBe(WETH);
      expect([p.decimals0, p.decimals1]).toEqual([6, 18]);
    }
    expect((deepest(pools)?.liquidity ?? 0n) > 0n).toBe(true);
  }, 60_000);

  test("spot and 30-minute TWAP agree within 1% and carry their source (Property 14)", async () => {
    const pool = deepest(await findV3Pools(client, mainnet, WETH, USDC));
    if (!pool) throw new Error("no pool");
    const spot = await spotPrice(client, pool, WETH);
    const twap = await twapPrice(client, pool, WETH);
    expect(spot.quote).toBe(USDC);
    expect(spot.price).toBeGreaterThan(100);
    expect(spot.price).toBeLessThan(100_000);
    expect(twap).not.toBeNull();
    expect(Math.abs((twap?.price ?? 0) / spot.price - 1)).toBeLessThan(0.01);
    for (const p of [spot, twap]) {
      expect(p?.source).toContain(pool.address);
      expect((p?.blockNumber ?? 0n) > 0n).toBe(true);
    }
  }, 60_000);

  test("USD prices: the stablecoin is 1, ETH matches the pool, WBTC routes", async () => {
    const usdc = await usdPrice(client, mainnet, USDC, { mode: "spot" });
    expect(usdc?.price).toBe(1);
    const eth = await usdPrice(client, mainnet, NATIVE_TOKEN as Address, { mode: "twap" });
    expect(eth?.price).toBeGreaterThan(100);
    expect(eth?.base).toBe(NATIVE_TOKEN as Address);
    const wbtc = await usdPrice(client, mainnet, token("WBTC"), { mode: "spot" });
    expect(wbtc?.price).toBeGreaterThan(1_000);
    expect(wbtc?.source).toContain("uniswap-v3:");
  }, 60_000);

  test("price history has 48 samples with ascending blocks and times", async () => {
    const pool = deepest(await findV3Pools(client, mainnet, WETH, USDC));
    if (!pool) throw new Error("no pool");
    const h = await priceHistory(client, pool, WETH, "24h");
    expect(h.samples.length).toBe(48);
    expect(h.source).toContain(pool.address);
    expect(h.toBlock - h.fromBlock).toBeGreaterThan(6_000n);
    for (let i = 1; i < h.samples.length; i++) {
      const [a, b] = [h.samples[i - 1], h.samples[i]] as [
        (typeof h.samples)[0],
        (typeof h.samples)[0],
      ];
      expect(b.block > a.block).toBe(true);
      expect(b.timestamp).toBeGreaterThan(a.timestamp);
      expect(b.price).toBeGreaterThan(0);
    }
  }, 120_000);

  test("balances read native and ERC-20 amounts in one call", async () => {
    const r = await balances(client, mainnet, ANVIL_ACCOUNT, [NATIVE_TOKEN as Address, USDC]);
    expect(r.balances).toEqual([
      { token: NATIVE_TOKEN as Address, amount: 10_000n * 10n ** 18n },
      { token: USDC, amount: 0n },
    ]);
    expect(r.blockNumber > 0n).toBe(true);
  }, 60_000);
});
