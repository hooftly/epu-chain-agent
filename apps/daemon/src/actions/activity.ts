import type { Address, ChainProfile, Hex } from "@epu-chain/shared";
import {
  type BlockWindow,
  type Price,
  recentWindow,
  type SwapActivity,
  usdPrice,
  v3Activity,
  v4Activity,
} from "@epu-chain/uniswap";
import { formatUnits, type PublicClient } from "viem";

/** A pool to read swaps for: a v3 pool by address, or a v4 pool by ID. */
export interface ActivityPool {
  version: "v3" | "v4";
  /** The v3 pool's address or the v4 pool's ID. */
  id: Address | Hex;
  /**
   * The pool's fee in hundredths of a bip. On v4 it is the LP fee: each swap's event carries the
   * whole fee it charged.
   */
  fee: number;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
}

/**
 * A pool's recent swaps in USD, over the hours its window spans: the volume, the fees traders
 * paid, and the part of them the pool's liquidity providers kept after any protocol fee.
 */
export interface PoolActivity {
  hours: number;
  swaps: number;
  volumeUsd: number | null;
  feesUsd: number | null;
  lpFeesUsd: number | null;
}

/** Reading a day of swaps costs far more than they change in minutes, so each pool's are kept. */
const KEEP_MS = 10 * 60_000;
const kept = new Map<string, { at: number; activity: SwapActivity }>();

async function swapsOf(
  client: PublicClient,
  profile: ChainProfile,
  pool: ActivityPool,
  window: () => Promise<BlockWindow>,
): Promise<SwapActivity> {
  const key = `${profile.id}:${pool.version}:${pool.id.toLowerCase()}`;
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < KEEP_MS) return hit.activity;
  const w = await window();
  let activity: SwapActivity;
  if (pool.version === "v3") {
    activity = await v3Activity(client, pool.id as Address, pool.fee, w);
  } else {
    const manager = profile.uniswap.v4PoolManager;
    if (!manager) throw new Error("this chain profile names no v4 PoolManager");
    activity = await v4Activity(client, manager, pool.id as Hex, pool.fee, w);
  }
  kept.set(key, { at: Date.now(), activity });
  return activity;
}

/**
 * Value one side of the swaps: the reference stablecoin when the pool holds it, otherwise
 * whichever token has a price.
 */
function inUsd(a: SwapActivity, pool: ActivityPool, p0: Price | null, p1: Price | null) {
  const stable = (p: Price | null) => p?.source === "reference-stable";
  const side = stable(p1) ? 1 : stable(p0) ? 0 : p1 ? 1 : p0 ? 0 : null;
  if (side === null) return { volumeUsd: null, feesUsd: null, lpFeesUsd: null };
  const [volume, fees, lpFees, decimals, price] =
    side === 0
      ? [a.volume0, a.feeVolume0, a.lpFeeVolume0, pool.decimals0, p0?.price ?? 0]
      : [a.volume1, a.feeVolume1, a.lpFeeVolume1, pool.decimals1, p1?.price ?? 0];
  const usd = (x: bigint) => Math.round(Number(formatUnits(x, decimals)) * price * 100) / 100;
  return { volumeUsd: usd(volume), feesUsd: usd(fees), lpFeesUsd: usd(lpFees) };
}

/**
 * Each pool's swaps over about the last day, in USD at spot prices, or null for a pool whose
 * swaps could not be read. For display and comparison only: nothing signs on these numbers.
 */
export async function poolsActivity(
  client: PublicClient,
  profile: ChainProfile,
  pools: ActivityPool[],
): Promise<(PoolActivity | null)[]> {
  if (!pools.length) return [];
  let windowRead: Promise<BlockWindow> | null = null;
  const window = () => {
    windowRead ??= recentWindow(client);
    return windowRead;
  };
  const tokens = [...new Set(pools.flatMap((p) => [p.token0, p.token1]))];
  const prices = new Map(
    await Promise.all(
      tokens.map(async (t) => [t, await usdPrice(client, profile, t).catch(() => null)] as const),
    ),
  );
  // One pool at a time: the client batches concurrent requests into one JSON-RPC call, and a
  // busy pool's page of logs is megabytes, so pages read together can pass the response limit.
  const out: (PoolActivity | null)[] = [];
  for (const pool of pools) {
    try {
      const a = await swapsOf(client, profile, pool, window);
      out.push({
        hours: Math.round(a.hours * 10) / 10,
        swaps: a.swaps,
        ...inUsd(a, pool, prices.get(pool.token0) ?? null, prices.get(pool.token1) ?? null),
      });
    } catch {
      out.push(null);
    }
  }
  return out;
}

/**
 * What a deposit might earn in fees a day: its share of the pool's in-range liquidity times what
 * the pool's liquidity providers kept over the last day. It assumes the price stays in range and
 * the pool's trading and liquidity stay as they were.
 */
export function feeEstimate(
  activity: PoolActivity | null,
  poolSharePct: number | null,
  depositUsd: number | null,
) {
  if (!activity || activity.lpFeesUsd === null || poolSharePct === null || activity.hours <= 0)
    return null;
  const perDay = (activity.lpFeesUsd * (poolSharePct / 100) * 24) / activity.hours;
  return {
    feesPerDayUsd: Math.round(perDay * 100) / 100,
    aprPct: depositUsd ? Math.round(((perDay * 365) / depositUsd) * 1000) / 10 : null,
  };
}
