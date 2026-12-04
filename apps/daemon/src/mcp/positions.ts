import { type Address, AppError, type ChainProfile, NATIVE_TOKEN } from "@epu-chain/shared";
import {
  type Position,
  type Price,
  priceFromSqrt,
  priceFromTick,
  usdPrice,
  v3Positions,
  v4Positions,
} from "@epu-chain/uniswap";
import { formatUnits, type PublicClient } from "viem";
import { nativeToken, resolveToken } from "../actions/tokens.ts";
import type { App } from "../app.ts";
import { referenceStable, requireAccount, round } from "./views.ts";

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The settings key under which the v4 position IDs listed for an account are kept (Req 24.1). */
const savedKey = (profileId: string, account: Address) =>
  `positions.v4.${profileId}.${account.toLowerCase()}`;

/** The v4 position IDs listed for this account: those the App minted and those the owner saved. */
export function savedV4Ids(app: App, profileId: string, account: Address): bigint[] {
  const raw = app.store.getSetting<string[]>(savedKey(profileId, account)) ?? [];
  return raw.flatMap((x) => (/^\d+$/.test(x) ? [BigInt(x)] : []));
}

/** Add v4 position IDs to the account's list. */
export function saveV4Ids(app: App, profileId: string, account: Address, ids: bigint[]): bigint[] {
  const all = [...new Set([...savedV4Ids(app, profileId, account), ...ids].map(String))];
  app.store.setSetting(savedKey(profileId, account), all);
  return all.map(BigInt);
}

/** Replace the account's list of v4 position IDs. */
export function setV4Ids(app: App, profileId: string, account: Address, ids: bigint[]): void {
  app.store.setSetting(savedKey(profileId, account), [...new Set(ids.map(String))]);
}

/** Symbols counted as quote currencies, in order of preference, after the reference stable. */
const STABLES = ["USDC", "USDT", "DAI"];

/**
 * Which side of a pair to quote prices in: a stablecoin first, then the native asset or its
 * wrapped token, else token1. Returns true when token0 is the quote side.
 */
export function quoteIsToken0(
  profile: ChainProfile,
  t0: { address: Address; symbol: string },
  t1: { address: Address; symbol: string },
): boolean {
  const rank = (t: { address: Address; symbol: string }) => {
    if (eq(t.address, profile.referenceStable)) return 0;
    if (STABLES.includes(t.symbol.toUpperCase())) return 1;
    if (eq(t.address, NATIVE_TOKEN) || eq(t.address, profile.wrappedNative)) return 2;
    return 3;
  };
  return rank(t0) < rank(t1);
}

export interface PositionView {
  version: "v3" | "v4";
  id: string;
  pair: string;
  pool: string;
  feePct: number;
  tickSpacing: number;
  /** A v4 pool's hooks contract. Positions in pools with hooks are listed but not changed. */
  hooks: string | null;
  token0: { address: Address; symbol: string };
  token1: { address: Address; symbol: string };
  /** Prices of `base` in `quote`: the range's bounds and the pool's current price. */
  base: string;
  quote: string;
  baseAddress: Address;
  quoteAddress: Address;
  priceLower: number;
  priceUpper: number;
  price: number;
  inRange: boolean;
  amount0: string;
  amount1: string;
  fees0: string;
  fees1: string;
  valueUsd: number | null;
  feesUsd: number | null;
  liquidity: string;
  tickLower: number;
  tickUpper: number;
  tick: number;
}

/**
 * A range's bounds and the current price as prices of one token in the other, quoted in a
 * stablecoin or the native asset when the pair has one (see `quoteIsToken0`).
 */
export function rangePrices(
  profile: ChainProfile,
  t0: { address: Address; symbol: string },
  t1: { address: Address; symbol: string },
  p: {
    tickLower: number;
    tickUpper: number;
    sqrtPriceX96: bigint;
    decimals0: number;
    decimals1: number;
  },
) {
  const flip = quoteIsToken0(profile, t0, t1);
  // priceFromTick is token1 per token0. Quoting in token0 inverts it and swaps the bounds.
  const lower = priceFromTick(p.tickLower, p.decimals0, p.decimals1);
  const upper = priceFromTick(p.tickUpper, p.decimals0, p.decimals1);
  const now = priceFromSqrt(p.sqrtPriceX96, p.decimals0, p.decimals1);
  return {
    flip,
    base: flip ? t1.symbol : t0.symbol,
    quote: flip ? t0.symbol : t1.symbol,
    priceLower: round(flip ? 1 / upper : lower),
    priceUpper: round(flip ? 1 / lower : upper),
    price: round(flip ? 1 / now : now),
  };
}

/** A token's symbol and decimals for display; an unreadable token gets its short address. */
export async function token(client: PublicClient, profile: ChainProfile, address: Address) {
  if (eq(address, NATIVE_TOKEN)) return nativeToken(profile);
  return resolveToken(client, profile, address).catch(() => ({
    address,
    symbol: `${address.slice(0, 6)}…${address.slice(-4)}`,
    decimals: 18,
    name: address,
  }));
}

/** Describe a position for tools and the UI, with USD values from the given prices. */
async function describe(
  client: PublicClient,
  profile: ChainProfile,
  p: Position,
  prices: Map<string, Price | null>,
): Promise<PositionView> {
  const [t0, t1] = await Promise.all([
    token(client, profile, p.token0),
    token(client, profile, p.token1),
  ]);
  const r = rangePrices(profile, t0, t1, p);
  const flip = r.flip;
  const usd = (amount: bigint, decimals: number, address: Address) => {
    const price = prices.get(address.toLowerCase());
    return price ? Number(formatUnits(amount, decimals)) * price.price : null;
  };
  const sum = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  const valueUsd = sum(
    usd(p.amount0, p.decimals0, p.token0),
    usd(p.amount1, p.decimals1, p.token1),
  );
  const feesUsd = sum(usd(p.fees0, p.decimals0, p.token0), usd(p.fees1, p.decimals1, p.token1));
  return {
    version: p.version,
    id: String(p.tokenId),
    pair: flip ? `${t1.symbol}/${t0.symbol}` : `${t0.symbol}/${t1.symbol}`,
    pool: p.pool,
    feePct: p.fee / 10_000,
    tickSpacing: p.tickSpacing,
    hooks: p.hooks,
    token0: { address: p.token0, symbol: t0.symbol },
    token1: { address: p.token1, symbol: t1.symbol },
    base: r.base,
    quote: r.quote,
    baseAddress: flip ? p.token1 : p.token0,
    quoteAddress: flip ? p.token0 : p.token1,
    priceLower: r.priceLower,
    priceUpper: r.priceUpper,
    price: r.price,
    inRange: p.inRange,
    amount0: formatUnits(p.amount0, p.decimals0),
    amount1: formatUnits(p.amount1, p.decimals1),
    fees0: formatUnits(p.fees0, p.decimals0),
    fees1: formatUnits(p.fees1, p.decimals1),
    valueUsd: valueUsd === null ? null : round(valueUsd, 8),
    feesUsd: feesUsd === null ? null : round(feesUsd, 8),
    liquidity: String(p.liquidity),
    tickLower: p.tickLower,
    tickUpper: p.tickUpper,
    tick: p.tick,
  };
}

/**
 * The account's liquidity positions on a chain (Req 24.1–24.2): v3 positions enumerated through
 * the position manager, and the v4 positions listed for the account plus any IDs given. Values
 * are at Uniswap v3 spot prices against the reference stablecoin, at one block.
 */
export async function positionsView(app: App, chain?: string, v4Ids: bigint[] = []) {
  const { client, profile } = await app.readChain(chain);
  const account = requireAccount(app);
  const blockNumber = await client.getBlockNumber();
  const ids = [...new Set([...savedV4Ids(app, profile.id, account), ...v4Ids].map(String))].map(
    BigInt,
  );
  const [v3, v4] = await Promise.all([
    v3Positions(client, profile, account, { blockNumber }),
    v4Positions(client, profile, account, ids, blockNumber),
  ]);
  const all = [...v3.positions, ...v4.positions];
  const tokens = [...new Set(all.flatMap((p) => [p.token0, p.token1]).map((t) => t.toLowerCase()))];
  const priced = await Promise.all(
    tokens.map((t) =>
      usdPrice(client, profile, t as Address, { mode: "spot", blockNumber }).catch(() => null),
    ),
  );
  const prices = new Map(tokens.map((t, i) => [t, priced[i] ?? null]));
  const positions = await Promise.all(all.map((p) => describe(client, profile, p, prices)));
  const totalUsd = round(
    positions.reduce((s, p) => s + (p.valueUsd ?? 0) + (p.feesUsd ?? 0), 0),
    10,
  );
  return {
    chain: profile.id,
    account,
    blockNumber,
    positions,
    totalUsd,
    unpriced: positions.filter((p) => p.valueUsd === null).map((p) => `${p.version} #${p.id}`),
    closed: { v3: v3.closed, v4: v4.closed },
    v3Owned: v3.owned,
    notOwned: v4.notOwned.map(String),
    /** The v4 IDs listed for the account: minted by this App or saved by the owner. */
    savedV4: savedV4Ids(app, profile.id, account).map(String),
    priceSource: `Uniswap v3 spot prices against ${referenceStable(profile).symbol}, read at block ${blockNumber}`,
    note:
      v3.owned > 50
        ? "Only the 50 newest v3 positions are read."
        : "v4 positions are listed when this App minted them or their IDs were saved.",
  };
}

/** One position, for a chart or an action, or an error naming what was not found. */
export async function findPosition(
  app: App,
  version: "v3" | "v4",
  id: bigint,
  chain?: string,
): Promise<PositionView> {
  const view = await positionsView(app, chain, version === "v4" ? [id] : []);
  const p = view.positions.find((x) => x.version === version && x.id === String(id));
  if (!p) {
    throw new AppError(
      "BadRequest",
      `no open ${version} position #${id} for this account on ${view.chain}`,
    );
  }
  return p;
}
