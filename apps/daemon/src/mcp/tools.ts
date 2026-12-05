import { AppError, NATIVE_TOKEN } from "@epu-chain/shared";
import {
  deepest,
  findV3Pools,
  findV4Pools,
  HISTORY_WINDOWS,
  poolToken,
  priceFromSqrt,
  spotPrice,
} from "@epu-chain/uniswap";
import { isAddress } from "viem";
import { z } from "zod";
import { poolsActivity } from "../actions/activity.ts";
import { prepareSwap, quoteSwap } from "../actions/prepare.ts";
import { submitPrepared } from "../actions/runner.ts";
import { nativeToken, resolveToken } from "../actions/tokens.ts";
import { amountArg, chainArg } from "./args.ts";
import {
  allocationChart,
  positionRangeChart,
  priceHistoryChart,
  quoteBreakdownChart,
} from "./charts.ts";
import { LP_TOOLS } from "./lp-tools.ts";
import { defineTool, summary, type Tool } from "./registry.ts";
import { actionView, pairHistory, portfolio, quoteView, referenceStable, round } from "./views.ts";
import { WALLET_TOOLS } from "./wallet-tools.ts";

const tokenArg = (what: string) =>
  z.string().min(1).describe(`${what}: a symbol such as "ETH" or "USDC", or a token address`);
const sideArg = z
  .enum(["exactIn", "exactOut"])
  .default("exactIn")
  .describe("exactIn: amount is what you pay. exactOut: amount is what you receive.");
const windowArg = z.enum(
  Object.keys(HISTORY_WINDOWS) as [
    keyof typeof HISTORY_WINDOWS,
    ...(keyof typeof HISTORY_WINDOWS)[],
  ],
);

const getStatus = defineTool({
  name: "get_status",
  tier: "read",
  description:
    "Wallet state (sealed, locked or unlocked), approval mode, whether Autopilot is paused, the active chain and account, the owner's limits, and how many actions await approval.",
  input: z.object({}),
  handler: async ({ app }) => {
    const status = app.status();
    const policy = app.store.getPolicy();
    const data = {
      ...status,
      chainName: status.activeProfile ? app.profiles.get(status.activeProfile.id)?.name : null,
      limits: policy
        ? {
            perTxCapUsd: policy.perTxCapUsd,
            dailyCapUsd: policy.dailyCapUsd,
            spentLast24hUsd: round(app.store.spentSince(Date.now() - 86_400_000), 8),
            autopilotDepositDailyUsd: policy.autopilotDepositDailyUsd,
            depositedLast24hUsd: round(app.store.depositedSince(Date.now() - 86_400_000), 8),
            maxSlippageBps: policy.maxSlippageBps,
          }
        : null,
    };
    return { text: summary(data), data };
  },
});

const listChains = defineTool({
  name: "list_chains",
  tier: "read",
  description: "Configured chain profiles. Fork profiles are local test forks, not real networks.",
  input: z.object({}),
  handler: async ({ app }) => {
    const active = app.status().activeProfile?.id ?? null;
    const data = [...app.profiles.values()].map((p) => ({
      id: p.id,
      name: p.name,
      chainId: p.chainId,
      fork: p.fork,
      active: p.id === active,
      nativeSymbol: p.nativeSymbol,
      swaps: p.uniswap.tradingApi,
      tokens: p.tokens.map((t) => t.symbol),
    }));
    return { text: summary(data), data };
  },
});

const getPortfolio = defineTool({
  name: "get_portfolio",
  tier: "read",
  description:
    "Balances of the native asset and the chain profile's tokens for the owner's account, with USD values from Uniswap v3 spot prices and the block they were read at.",
  input: z.object({ chain: chainArg }),
  handler: async ({ app }, { chain }) => {
    const data = await portfolio(app, chain);
    return { text: summary(data), data };
  },
});

const findToken = defineTool({
  name: "find_token",
  tier: "read",
  description:
    "Look up a token by symbol or name among the chain profile's tokens, or read symbol and decimals onchain for an address.",
  input: z.object({ query: z.string().min(1).max(64), chain: chainArg }),
  handler: async ({ app }, { query, chain }) => {
    const { client, profile } = await app.readChain(chain);
    const q = query.trim();
    if (isAddress(q, { strict: false })) {
      const t = await resolveToken(client, profile, q);
      const data = { chain: profile.id, matches: [{ ...t, listed: profile.tokens.includes(t) }] };
      return { text: summary(data), data };
    }
    const needle = q.toLowerCase();
    const all = [nativeToken(profile), ...profile.tokens];
    const matches = all
      .filter(
        (t) => t.symbol.toLowerCase().includes(needle) || t.name.toLowerCase().includes(needle),
      )
      .sort(
        (a, b) =>
          Number(b.symbol.toLowerCase() === needle) - Number(a.symbol.toLowerCase() === needle),
      )
      .slice(0, 10)
      .map((t) => ({ ...t, native: t.address === NATIVE_TOKEN, listed: true }));
    const data = {
      chain: profile.id,
      matches,
      note: matches.length ? undefined : "No listed token matches; pass the token's address.",
    };
    return { text: summary(data), data };
  },
});

const findPools = defineTool({
  name: "find_pools",
  tier: "read",
  description:
    "Uniswap pools for a token pair: v3 pools across the standard fee tiers, with in-range liquidity and the spot price in the deepest pool, and v4 pools without hooks. Each pool has `last24h`: its swaps over about the last day, read from its swap events, with the volume, the fees traders paid (`feesUsd`, any protocol fee included) and the part liquidity providers kept (`lpFeesUsd`), in USD at spot prices (null if they could not be read). Use it to compare pools by trading activity, alongside liquidity: a thin pool's volume can be inflated by trading against oneself. On v4, ETH and WETH pools are different pools.",
  input: z.object({
    tokenA: tokenArg("First token"),
    tokenB: tokenArg("Second token"),
    chain: chainArg,
  }),
  handler: async ({ app }, { tokenA, tokenB, chain }) => {
    const { client, profile } = await app.readChain(chain);
    const [a, b] = await Promise.all([
      resolveToken(client, profile, tokenA),
      resolveToken(client, profile, tokenB),
    ]);
    const [pools, v4] = await Promise.all([
      findV3Pools(client, profile, a.address, b.address),
      findV4Pools(client, profile, a.address, b.address).catch(() => []),
    ]);
    const activity = await poolsActivity(client, profile, [
      ...pools.map((p) => ({
        version: "v3" as const,
        id: p.address,
        fee: p.fee,
        token0: p.token0,
        token1: p.token1,
        decimals0: p.decimals0,
        decimals1: p.decimals1,
      })),
      ...v4.map((p) => ({
        version: "v4" as const,
        id: p.id,
        fee: p.key.fee,
        token0: p.key.currency0,
        token1: p.key.currency1,
        decimals0: p.decimals0,
        decimals1: p.decimals1,
      })),
    ]);
    const last24h = new Map(
      [...pools.map((p) => p.address.toLowerCase()), ...v4.map((p) => p.id.toLowerCase())].map(
        (id, i) => [id, activity[i] ?? null],
      ),
    );
    const best = deepest(pools);
    const spot = best
      ? await spotPrice(client, best, poolToken(profile, a.address)).catch(() => null)
      : null;
    const data = {
      chain: profile.id,
      pair: `${a.symbol}/${b.symbol}`,
      pools: pools
        .sort((x, y) => (y.liquidity > x.liquidity ? 1 : y.liquidity < x.liquidity ? -1 : 0))
        .map((p) => ({
          address: p.address,
          feePct: p.fee / 10_000,
          liquidity: p.liquidity,
          deepest: p === best,
          last24h: last24h.get(p.address.toLowerCase()) ?? null,
        })),
      spot:
        best && spot
          ? { price: round(spot.price), source: spot.source, blockNumber: spot.blockNumber }
          : null,
      v4Pools: v4
        .sort((x, y) => (y.liquidity > x.liquidity ? 1 : y.liquidity < x.liquidity ? -1 : 0))
        .map((p) => ({
          id: p.id,
          feePct: p.key.fee / 10_000,
          tickSpacing: p.key.tickSpacing,
          liquidity: p.liquidity,
          last24h: last24h.get(p.id.toLowerCase()) ?? null,
          // token1 per token0, in the pool's own order.
          price: `${round(priceFromSqrt(p.sqrtPriceX96, p.decimals0, p.decimals1))} ${
            p.key.currency1 === b.address ? b.symbol : a.symbol
          } per ${p.key.currency0 === a.address ? a.symbol : b.symbol}`,
        })),
    };
    return { text: summary(data), data };
  },
});

const getQuote = defineTool({
  name: "get_quote",
  tier: "read",
  description:
    "A swap quote for the owner's account on the active chain: from the Uniswap Trading API when the owner has set a key, otherwise from Uniswap v3 pools quoted onchain (the result's quotedBy says which). Prepares nothing; use prepare_swap to propose the swap.",
  input: z.object({
    tokenIn: tokenArg("Token to pay"),
    tokenOut: tokenArg("Token to receive"),
    amount: amountArg,
    side: sideArg,
  }),
  handler: async ({ app }, input) => {
    const data = quoteView(await quoteSwap(app, input), input.side);
    return { text: summary(data), data };
  },
});

const getPriceHistory = defineTool({
  name: "get_price_history",
  tier: "read",
  description:
    "48 price samples of a token across a window, read from the deepest Uniswap v3 pool at past blocks on the active chain. The quote token defaults to the reference stablecoin.",
  input: z.object({
    base: tokenArg("Token to price"),
    quote: tokenArg("Token to price it in").optional(),
    window: windowArg,
  }),
  handler: async ({ app }, { base, quote, window }) => {
    const chain = await app.activeChain();
    const [b, q] = await Promise.all([
      resolveToken(chain.client, chain.profile, base),
      quote ? resolveToken(chain.client, chain.profile, quote) : referenceStable(chain.profile),
    ]);
    const data = await pairHistory(chain, b, q, window);
    const { samples, ...rest } = data;
    const text = summary({
      ...rest,
      first: samples[0],
      last: samples.at(-1),
      min: Math.min(...samples.map((s) => s.price)),
      max: Math.max(...samples.map((s) => s.price)),
      samples: samples.length,
    });
    return { text, data };
  },
});

const showChart = defineTool({
  name: "show_chart",
  tier: "read",
  description:
    "Show the user a chart. The app computes the data itself from fresh reads: allocation (params: chain?), price_history (params: base, quote?, window), quote_breakdown (params: tokenIn, tokenOut, amount, side?), position_range (params: version, positionId, window?) for a liquidity position's range against the price.",
  input: z.object({
    kind: z.enum(["allocation", "price_history", "quote_breakdown", "position_range"]),
    params: z
      .object({
        chain: chainArg,
        base: z.string().optional(),
        quote: z.string().optional(),
        window: windowArg.optional(),
        tokenIn: z.string().optional(),
        tokenOut: z.string().optional(),
        amount: z.string().optional(),
        side: z.enum(["exactIn", "exactOut"]).optional(),
        version: z.enum(["v3", "v4"]).optional(),
        positionId: z.string().regex(/^\d+$/).optional(),
      })
      .default({}),
  }),
  handler: async ({ app }, { kind, params }) => {
    let chart: Awaited<ReturnType<typeof allocationChart>>;
    if (kind === "allocation") {
      chart = await allocationChart(app, params.chain);
    } else if (kind === "price_history") {
      if (!params.base || !params.window) {
        throw new AppError("BadRequest", "price_history needs params.base and params.window");
      }
      chart = await priceHistoryChart(app, params.base, params.quote, params.window);
    } else if (kind === "position_range") {
      if (!params.version || !params.positionId) {
        throw new AppError(
          "BadRequest",
          "position_range needs params.version and params.positionId",
        );
      }
      chart = await positionRangeChart(
        app,
        params.version,
        BigInt(params.positionId),
        params.window ?? "7d",
      );
    } else {
      const amount = amountArg.safeParse(params.amount);
      if (!params.tokenIn || !params.tokenOut || !amount.success) {
        throw new AppError(
          "BadRequest",
          "quote_breakdown needs params.tokenIn, params.tokenOut and a decimal params.amount",
        );
      }
      chart = await quoteBreakdownChart(app, {
        tokenIn: params.tokenIn,
        tokenOut: params.tokenOut,
        amount: amount.data,
        side: params.side ?? "exactIn",
      });
    }
    const points = chart.series.reduce((n, s) => n + s.points.length, 0);
    return {
      text: summary({ shown: chart.title, kind, points, source: chart.source }),
      data: chart,
    };
  },
});

const getPendingAction = defineTool({
  name: "get_pending_action",
  tier: "read",
  description:
    "Status of a proposed action: awaiting approval, signing, confirmed, failed, rejected, expired or refused, with the policy result and transaction hashes.",
  input: z.object({ id: z.string().regex(/^pa_[a-z2-7]{12}$/) }),
  handler: async ({ app }, { id }) => {
    const a = app.store.getAction(id);
    if (!a) throw new AppError("BadRequest", `no action ${id}`);
    const data = actionView(a, app.profiles.get(a.profileId));
    return { text: summary(data), data };
  },
});

const listActivity = defineTool({
  name: "list_activity",
  tier: "read",
  description:
    "Recent entries from the Activity Log: actions, approvals, transactions, lock and pause changes.",
  input: z.object({ limit: z.number().int().min(1).max(100).default(20) }),
  handler: async ({ app }, { limit }) => {
    const data = app.store.listActivity({ limit });
    return { text: summary(data), data };
  },
});

const prepareSwapTool = defineTool({
  name: "prepare_swap",
  tier: "prepare",
  description:
    "Propose a swap through Uniswap on the active chain. The app quotes it, builds and simulates the transactions, and checks the owner's policy. It is then signed only if the owner approves it in the app, or Autopilot approves it within the owner's limits. You cannot approve or sign it.",
  input: z.object({
    tokenIn: tokenArg("Token to pay"),
    tokenOut: tokenArg("Token to receive"),
    amount: amountArg,
    side: sideArg,
    slippageBps: z
      .number()
      .int()
      .min(1)
      .max(10_000)
      .optional()
      .describe("Slippage tolerance in basis points; capped at the owner's maximum"),
  }),
  handler: async ({ app, sessionId }, input) => {
    const prepared = await prepareSwap(app, input, sessionId);
    const action = submitPrepared(app, prepared, "agent");
    const data = actionView(action, app.profiles.get(action.profileId));
    return { text: summary(data), data };
  },
});

const pauseAutopilot = defineTool({
  name: "pause_autopilot",
  tier: "tighten",
  description:
    "Pause Autopilot so nothing is signed without the owner's approval. Only the owner can resume it.",
  input: z.object({ reason: z.string().min(1).max(200) }),
  handler: async ({ app }, { reason }) => {
    const p = app.policy();
    if (!p.paused) {
      app.store.setPolicy({ ...p, paused: true });
      app.log("autopilot.pause", "agent", { reason });
      app.emit({ type: "status" });
    }
    const data = app.status();
    return { text: summary(data), data };
  },
});

/** Every tool an agent can call. */
export const TOOLS: readonly Tool[] = [
  getStatus,
  listChains,
  getPortfolio,
  findToken,
  findPools,
  getQuote,
  getPriceHistory,
  showChart,
  getPendingAction,
  listActivity,
  prepareSwapTool,
  ...WALLET_TOOLS,
  ...LP_TOOLS,
  pauseAutopilot,
];
