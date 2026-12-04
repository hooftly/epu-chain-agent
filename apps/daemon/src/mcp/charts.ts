import { AppError, ChartSpec } from "@epu-chain/shared";
import { type HistoryWindow, usdPrice } from "@epu-chain/uniswap";
import { formatUnits } from "viem";
import { quoteSwap, type SwapRequest } from "../actions/prepare.ts";
import { resolveToken } from "../actions/tokens.ts";
import type { App } from "../app.ts";
import { findPosition } from "./positions.ts";
import { pairHistory, portfolio, quoteSource, referenceStable, round } from "./views.ts";

const dollars = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Allocation of the portfolio by USD value. Unpriced holdings are left out and named. */
export async function allocationChart(app: App, chain?: string): Promise<ChartSpec> {
  const p = await portfolio(app, chain);
  const priced = p.holdings.filter((h) => h.valueUsd !== null && h.valueUsd > 0);
  const unpriced = p.unpriced.length ? `; no price for ${p.unpriced.join(", ")}` : "";
  return ChartSpec.parse({
    kind: "allocation",
    title: `Portfolio on ${p.chainName}: ${dollars(p.totalUsd)} USD`,
    source: `${p.priceSource}${unpriced}`,
    range: { toBlock: p.blockNumber },
    series: [
      {
        name: "Value (USD)",
        points: [
          ...priced.map((h) => ({ x: h.symbol, y: round(h.valueUsd as number, 8) })),
          ...(p.positionsUsd ? [{ x: "Liquidity positions", y: round(p.positionsUsd, 8) }] : []),
        ],
      },
    ],
  });
}

/** Price of `base` in `quote` (default: the reference stablecoin) across a window. */
export async function priceHistoryChart(
  app: App,
  base: string,
  quote: string | undefined,
  window: HistoryWindow,
): Promise<ChartSpec> {
  const chain = await app.activeChain();
  const [b, q] = await Promise.all([
    resolveToken(chain.client, chain.profile, base),
    quote ? resolveToken(chain.client, chain.profile, quote) : referenceStable(chain.profile),
  ]);
  const h = await pairHistory(chain, b, q, window);
  const first = h.samples[0];
  const last = h.samples.at(-1);
  return ChartSpec.parse({
    kind: "price_history",
    title: `${h.base} in ${h.quote}, last ${window}`,
    source: h.source,
    range: {
      fromBlock: h.fromBlock,
      toBlock: h.toBlock,
      ...(first ? { from: first.timestamp * 1000 } : {}),
      ...(last ? { to: last.timestamp * 1000 } : {}),
    },
    series: [
      {
        name: `${h.base}/${h.quote}`,
        points: h.samples.map((s) => ({ x: s.timestamp * 1000, y: s.price })),
      },
    ],
    marks: last ? [{ label: "latest", y: last.price }] : [],
  });
}

/** What a swap would cost and return, in USD at spot prices, from a fresh quote. */
export async function quoteBreakdownChart(app: App, req: SwapRequest): Promise<ChartSpec> {
  const q = await quoteSwap(app, req);
  const { client, profile, tokenIn, tokenOut, quote } = q;
  const at = await client.getBlockNumber();
  const [pIn, pOut] = await Promise.all([
    usdPrice(client, profile, tokenIn.address, { mode: "spot", blockNumber: at }).catch(() => null),
    usdPrice(client, profile, tokenOut.address, { mode: "spot", blockNumber: at }).catch(
      () => null,
    ),
  ]);
  if (!pIn || !pOut) {
    const missing = pIn ? tokenOut.symbol : tokenIn.symbol;
    throw new AppError("UnavailableOnChain", `no USD price for ${missing}; use get_quote instead`);
  }
  const usd = (amount: bigint, decimals: number, price: number) =>
    round(Number(formatUnits(amount, decimals)) * price, 8);
  const amountIn = formatUnits(quote.amountIn, tokenIn.decimals);
  const amountOut = formatUnits(quote.amountOut, tokenOut.decimals);
  const points: { x: string; y: number }[] = [
    {
      x: `You pay (${amountIn} ${tokenIn.symbol})`,
      y: usd(quote.amountIn, tokenIn.decimals, pIn.price),
    },
    {
      x: `Quoted (${amountOut} ${tokenOut.symbol})`,
      y: usd(quote.amountOut, tokenOut.decimals, pOut.price),
    },
    {
      x: `Minimum after ${q.slippageBps / 100}% slippage`,
      y: usd(quote.minimumOut, tokenOut.decimals, pOut.price),
    },
  ];
  const gas = quote.gasFeeUsd === null ? Number.NaN : Number(quote.gasFeeUsd);
  if (Number.isFinite(gas)) points.push({ x: "Network fee", y: round(gas, 6) });
  return ChartSpec.parse({
    kind: "quote_breakdown",
    title: `${tokenIn.symbol} → ${tokenOut.symbol} quote in USD`,
    source: `${quoteSource(quote)}; USD at Uniswap v3 spot prices against ${referenceStable(profile).symbol}, block ${at}`,
    range: { toBlock: at },
    series: [{ name: "USD", points }],
  });
}

/**
 * A liquidity position's range against the pair's price history (Req 15.3, 24.4). History comes
 * from the pair's deepest v3 pool, so a v4 position is drawn against its v3 counterpart.
 */
export async function positionRangeChart(
  app: App,
  version: "v3" | "v4",
  id: bigint,
  window: HistoryWindow,
): Promise<ChartSpec> {
  const chain = await app.activeChain();
  const p = await findPosition(app, version, id);
  const [b, q] = await Promise.all([
    resolveToken(chain.client, chain.profile, p.baseAddress),
    resolveToken(chain.client, chain.profile, p.quoteAddress),
  ]);
  const h = await pairHistory(chain, b, q, window);
  const first = h.samples[0];
  const last = h.samples.at(-1);
  return ChartSpec.parse({
    kind: "position_range",
    title: `${version} #${p.id} ${p.pair} ${p.feePct}%: ${p.inRange ? "in range" : "out of range"}`,
    source: `${h.source}; the range and current price from the ${version} position and its pool`,
    range: {
      fromBlock: h.fromBlock,
      toBlock: h.toBlock,
      ...(first ? { from: first.timestamp * 1000 } : {}),
      ...(last ? { to: last.timestamp * 1000 } : {}),
    },
    series: [
      {
        name: `${h.base}/${h.quote}`,
        points: h.samples.map((s) => ({ x: s.timestamp * 1000, y: s.price })),
      },
    ],
    marks: [
      { label: "min", y: p.priceLower },
      { label: "max", y: p.priceUpper },
      { label: "now", y: p.price },
    ],
  });
}
