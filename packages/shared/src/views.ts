import type { Address } from "./primitives.ts";

// What the portfolio and positions reads return: the agent's tools, the owner API and the UI's
// cards all use these shapes, so the daemon and the UI share one definition.

/** A value as it arrives over JSON: bigints are sent as decimal strings (see `bigintReplacer`). */
export type Json<T> = T extends bigint
  ? string
  : T extends readonly (infer U)[]
    ? Json<U>[]
    : T extends object
      ? { [K in keyof T]: Json<T[K]> }
      : T;

export interface Holding {
  symbol: string;
  address: Address;
  amount: string;
  priceUsd: number | null;
  valueUsd: number | null;
  priceSource: string | null;
}

export interface PortfolioView {
  chain: string;
  chainName: string;
  fork: boolean;
  account: Address;
  blockNumber: bigint;
  holdings: Holding[];
  walletUsd: number;
  /** Null when the positions could not be read; the total then leaves them out. */
  positionsUsd: number | null;
  positionCount: number | null;
  totalUsd: number;
  unpriced: string[];
  priceSource: string;
  scope: string;
  /** Every asset counted, held or not: the native asset first, then the profile's tokens. */
  tracked: string[];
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

export interface PositionsView {
  chain: string;
  account: Address;
  blockNumber: bigint;
  positions: PositionView[];
  totalUsd: number;
  unpriced: string[];
  closed: { v3: number; v4: number };
  v3Owned: number;
  notOwned: string[];
  /** The v4 IDs listed for the account: minted by this App or saved by the owner. */
  savedV4: string[];
  priceSource: string;
  note: string;
}
