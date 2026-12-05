import type { ActiveChain } from "@epu-chain/chain";
import { namedContracts, needsAdditions } from "@epu-chain/policy";
import {
  type Address,
  AppError,
  type ChainProfile,
  type Holding,
  type PendingAction,
  type PortfolioView,
  sameAddress,
  type TokenInfo,
} from "@epu-chain/shared";
import {
  balances,
  deepest,
  findV3Pools,
  type HistoryWindow,
  type PriceSample,
  poolToken,
  priceHistory,
  usdPrice,
} from "@epu-chain/uniswap";
import { formatUnits, type PublicClient } from "viem";
import { actionTitle } from "../actions/describe.ts";
import type { quoteSwap, SwapRequest } from "../actions/prepare.ts";
import { nativeToken } from "../actions/tokens.ts";
import type { App } from "../app.ts";
import { positionsView } from "./positions.ts";

/** Round for display; prices and values are floats, never used for signing. */
export const round = (n: number, digits = 6) => Number(n.toPrecision(digits));

export function requireAccount(app: App): Address {
  const account = app.wallet.account();
  if (!account) throw new AppError("BadRequest", "no wallet is set up yet");
  return account;
}

export function referenceStable(profile: ChainProfile): TokenInfo {
  const t = profile.tokens.find((x) => x.address === profile.referenceStable);
  if (!t)
    throw new AppError("InvalidProfile", `${profile.id} does not list its reference stablecoin`);
  return t;
}

/** Balances of the native asset and the profile's tokens, valued at Uniswap v3 spot prices. */
export async function portfolio(app: App, chain?: string): Promise<PortfolioView> {
  const { client, profile } = await app.readChain(chain);
  const account = requireAccount(app);
  const tokens = [nativeToken(profile), ...profile.tokens];
  const { balances: bals, blockNumber } = await balances(
    client,
    profile,
    account,
    tokens.map((t) => t.address),
  );
  const held = bals.filter((b) => b.amount > 0n);
  const prices = await Promise.all(
    held.map((b) => usdPrice(client, profile, b.token, { blockNumber }).catch(() => null)),
  );
  const holdings: Holding[] = held.map((b, i) => {
    const token = tokens.find((t) => t.address === b.token) as TokenInfo;
    const amount = Number(formatUnits(b.amount, token.decimals));
    const price = prices[i];
    return {
      symbol: token.symbol,
      address: token.address,
      amount: formatUnits(b.amount, token.decimals),
      priceUsd: price ? round(price.price) : null,
      valueUsd: price ? round(price.price * amount, 8) : null,
      priceSource: price?.source ?? null,
    };
  });
  holdings.sort((a, b) => (b.valueUsd ?? -1) - (a.valueUsd ?? -1));
  const walletUsd = round(
    holdings.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0),
    10,
  );
  // Liquidity positions count toward the total (Req 24.4). A failed read leaves them out, and
  // says so, rather than failing the whole portfolio.
  const lp = await positionsView(app, chain).catch(() => null);
  const totalUsd = round(walletUsd + (lp?.totalUsd ?? 0), 10);
  return {
    chain: profile.id,
    chainName: profile.name,
    fork: profile.fork,
    account,
    blockNumber,
    holdings,
    walletUsd,
    positionsUsd: lp ? lp.totalUsd : null,
    positionCount: lp ? lp.positions.length : null,
    totalUsd,
    unpriced: holdings.filter((h) => h.valueUsd === null).map((h) => h.symbol),
    priceSource: `Uniswap v3 spot prices against ${referenceStable(profile).symbol}, read at block ${blockNumber}`,
    scope: "the native asset and the tokens listed in this chain profile",
    /** Every asset counted, held or not: the native asset first, then the profile's tokens. */
    tracked: tokens.map((t) => t.symbol),
  };
}

/** Average seconds per block over the last 1,000 blocks. */
export async function averageBlockTime(client: PublicClient): Promise<number> {
  const latest = await client.getBlock();
  const earlier = await client.getBlock({ blockNumber: latest.number - 1_000n });
  const seconds = Number(latest.timestamp - earlier.timestamp) / 1_000;
  return seconds > 0 ? seconds : 12;
}

/**
 * 48 price samples of `base` in `quote` across the window, from the deepest direct v3 pool, or
 * through the wrapped native token when no direct pool exists.
 */
export async function pairHistory(
  { client, profile }: ActiveChain,
  base: TokenInfo,
  quote: TokenInfo,
  window: HistoryWindow,
) {
  const b = poolToken(profile, base.address);
  const q = poolToken(profile, quote.address);
  if (b === q) throw new AppError("BadRequest", "base and quote are the same token");
  const [blockTimeSeconds, toBlock] = await Promise.all([
    averageBlockTime(client),
    client.getBlockNumber(),
  ]);
  const opts = { blockTimeSeconds, toBlock };
  const direct = deepest(await findV3Pools(client, profile, b, q));
  let samples: PriceSample[];
  let pools: Address[];
  let fromBlock: bigint;
  if (direct) {
    const h = await priceHistory(client, direct, b, window, opts);
    samples = h.samples;
    pools = [h.pool];
    fromBlock = h.fromBlock;
  } else {
    const w = profile.wrappedNative;
    const [p1, p2] = await Promise.all([
      findV3Pools(client, profile, b, w).then(deepest),
      findV3Pools(client, profile, w, q).then(deepest),
    ]);
    if (!p1 || !p2 || b === w || q === w) {
      throw new AppError(
        "UnavailableOnChain",
        `no Uniswap v3 pool prices ${base.symbol} in ${quote.symbol} on ${profile.name}`,
      );
    }
    const [h1, h2] = await Promise.all([
      priceHistory(client, p1, b, window, opts),
      priceHistory(client, p2, w, window, opts),
    ]);
    samples = h1.samples.map((s, i) => ({ ...s, price: s.price * (h2.samples[i]?.price ?? NaN) }));
    pools = [h1.pool, h2.pool];
    fromBlock = h1.fromBlock;
  }
  const points = samples.map((s) => ({ ...s, price: round(s.price) }));
  const first = points[0]?.price;
  const last = points.at(-1)?.price;
  return {
    base: base.symbol,
    quote: quote.symbol,
    window,
    samples: points,
    pools,
    source: `Uniswap v3 slot0 at ${points.length} past blocks (${pools.join(" → ")})`,
    fromBlock,
    toBlock,
    changePct: first && last ? round(((last - first) / first) * 100, 4) : null,
  };
}

export type SwapQuote = Awaited<ReturnType<typeof quoteSwap>>;

/** Where a quote came from, in words. */
export function quoteSource(quote: SwapQuote["quote"]): string {
  return quote.source === "tradingApi"
    ? `Uniswap Trading API quote ${quote.requestId}`
    : "Direct route: Uniswap v3 quoter, onchain (no Trading API key)";
}

/** A swap quote in human units. Nothing is prepared or signed. */
export function quoteView(q: SwapQuote, side: SwapRequest["side"]) {
  const { tokenIn, tokenOut, quote } = q;
  return {
    chain: q.profile.id,
    side,
    tokenIn: { symbol: tokenIn.symbol, address: tokenIn.address },
    tokenOut: { symbol: tokenOut.symbol, address: tokenOut.address },
    amountIn: formatUnits(quote.amountIn, tokenIn.decimals),
    amountOut: formatUnits(quote.amountOut, tokenOut.decimals),
    minimumOut: formatUnits(quote.minimumOut, tokenOut.decimals),
    maximumIn: formatUnits(quote.maximumIn, tokenIn.decimals),
    slippageBps: q.slippageBps,
    priceImpactPct: quote.priceImpactPct,
    gasFeeUsd: quote.gasFeeUsd,
    route: quote.routeString,
    // The direct route reads allowances only when it prepares the swap.
    needsPermit: quote.source === "tradingApi" ? quote.permitTransaction !== null : null,
    quotedAtBlock: quote.blockNumber,
    quotedBy: quote.source,
    source: quoteSource(quote),
  };
}

/** A Pending Action as the model and the UI see it. */
/** What an action does, by kind, in human units for the agent. */
function actionDetail(a: PendingAction): Record<string, unknown> {
  switch (a.kind) {
    case "swap": {
      const s = a.summary;
      return {
        swap: {
          side: s.side,
          tokenIn: s.symbolIn,
          tokenOut: s.symbolOut,
          amountIn: formatUnits(s.amountIn, s.decimalsIn),
          amountOut: formatUnits(s.amountOut, s.decimalsOut),
          minimumOut: formatUnits(s.minimumOut, s.decimalsOut),
          priceImpactPct: s.priceImpactPct,
          gasFeeUsd: s.gasFeeUsd,
          route: s.route,
          quotedBy: s.source,
        },
      };
    }
    case "wrap":
    case "unwrap":
      return { [a.kind]: { amount: formatUnits(a.summary.amount, 18) } };
    case "send": {
      const s = a.summary;
      return {
        send: {
          token: s.symbol,
          amount: formatUnits(s.amount, s.decimals),
          to: s.recipient,
          ensName: s.ensName,
          savedAs: s.label,
          recipientIsContract: s.recipientIsContract,
        },
      };
    }
    case "call": {
      const s = a.summary;
      return {
        call: {
          to: s.target,
          function: s.signature,
          args: s.args,
          value: formatUnits(s.value, 18),
          targetIsContract: s.targetIsContract,
        },
      };
    }
    case "revoke": {
      const s = a.summary;
      return {
        revoke: {
          token: s.symbol,
          spender: s.spender,
          spenderName: s.spenderName,
          via: s.via,
          previous: formatUnits(s.previous, s.decimals),
        },
      };
    }
    case "liquidity": {
      const s = a.summary;
      const f0 = (x: bigint) => formatUnits(x, s.decimals0);
      const f1 = (x: bigint) => formatUnits(x, s.decimals1);
      return {
        liquidity: {
          op: s.op,
          version: s.version,
          position: s.tokenId === null ? null : String(s.tokenId),
          pool: `${s.base}/${s.quote} ${s.fee / 10_000}%`,
          range: `${s.priceLower} to ${s.priceUpper} ${s.quote} per ${s.base}`,
          price: `${s.price} ${s.quote} per ${s.base}`,
          inRange: s.tickLower <= s.tick && s.tick < s.tickUpper,
          [s.symbol0]: {
            expected: f0(s.amount0),
            max: f0(s.amount0Max),
            min: f0(s.amount0Min),
            fees: f0(s.fees0),
          },
          [s.symbol1]: {
            expected: f1(s.amount1),
            max: f1(s.amount1Max),
            min: f1(s.amount1Min),
            fees: f1(s.fees1),
          },
          percentRemoved: s.percent,
          market: s.market,
          poolShare: s.poolShare,
        },
      };
    }
  }
}

/** Simulated balance changes in human units, by symbol when the action labels the token. */
function changes(a: PendingAction): Record<string, string> {
  return Object.fromEntries(
    Object.entries(a.sim.deltas).map(([token, d]) => {
      const t = a.tokens[token];
      return [t?.symbol ?? token, t ? formatUnits(d, t.decimals) : d.toString()];
    }),
  );
}

/**
 * What a waiting action needs that the Policy does not list. Each contract the profile names
 * carries its name, and each of the profile's own tokens its symbol, so the agent can say what it
 * is. Another token's symbol is left out: any contract can call itself anything.
 */
function notInPolicy(a: PendingAction, profile: ChainProfile | undefined) {
  const add = a.policy.additions;
  if (!needsAdditions(add)) return undefined;
  const named = profile?.id === a.profileId ? namedContracts(profile) : [];
  const label = (address: Address) =>
    Object.entries(a.tokens).find(([t]) => sameAddress(t, address))?.[1];
  return {
    chains: add.chains,
    contracts: add.contracts.map((address) => {
      const name = named.find((c) => sameAddress(c.address, address))?.name;
      return name ? { address, name } : { address };
    }),
    tokens: add.tokens.map((address) => {
      const t = label(address);
      return t?.listed ? { address, symbol: t.symbol } : { address };
    }),
    recipients: add.recipients,
  };
}

export function actionView(a: PendingAction, profile: ChainProfile | undefined) {
  const next: Record<string, string> = {
    awaiting_approval: "Waiting for the owner to approve or reject it in the app.",
    auto_approved: "Autopilot approved it within the owner's limits and is signing it.",
    approved: "The owner approved it; it is being signed.",
    signing: "Being signed and sent.",
    submitted: "Sent; waiting for confirmation.",
    confirmed: "Confirmed onchain.",
    failed: "It failed; nothing further will happen.",
    rejected: "The owner rejected it.",
    expired: "It expired before anyone approved it.",
    refused_by_policy: "Refused by the owner's policy; nobody can approve it.",
    prepared: "Prepared.",
  };
  if (a.status === "awaiting_approval" && needsAdditions(a.policy.additions))
    next.awaiting_approval =
      "Waiting for the owner in the app. It uses something the owner's policy does not list " +
      "(see notInPolicy); the owner may approve it once, or allow it from now on.";
  return {
    id: a.id,
    status: a.status,
    next: next[a.status],
    kind: a.kind,
    chain: a.profileId,
    title: actionTitle(a),
    ...actionDetail(a),
    balanceChanges: changes(a),
    steps: a.decoded.map((d) => d.kind),
    simulation: a.sim.ok ? "passed" : `failed: ${a.sim.revertReason ?? "reverted"}`,
    violations: a.policy.violations,
    ...(needsAdditions(a.policy.additions) ? { notInPolicy: notInPolicy(a, profile) } : {}),
    txHashes: a.txHashes,
    explorer: profile ? a.txHashes.map((h) => `${profile.explorer}/tx/${h}`) : [],
    expiresAt: new Date(a.expiresAt).toISOString(),
  };
}
