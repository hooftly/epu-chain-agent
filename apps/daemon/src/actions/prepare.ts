import { randomBytes } from "node:crypto";
import { evaluate, type PolicyInput } from "@epu-chain/policy";
import {
  type Address,
  AppError,
  type ChainProfile,
  type DecodedStep,
  type PendingAction,
  type SimResult,
  type TokenInfo,
  type TxRequest,
} from "@epu-chain/shared";
import {
  buildDirectSwap,
  type ClassicQuote,
  type DirectQuote,
  decodeStep,
  directApprovals,
  type QuoteInput,
  quoteDirect,
  routerCommandNames,
} from "@epu-chain/uniswap";
import { type PublicClient, parseUnits } from "viem";
import type { App } from "../app.ts";
import { simulateBundle } from "./simulate.ts";
import { resolveToken } from "./tokens.ts";
import { twapValueUsd } from "./valuation.ts";

export const ACTION_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Router deadline for a direct swap, about as far ahead as the Trading API sets it. */
const DIRECT_DEADLINE_S = 30n * 60n;
/** A direct quote may return at most this much less value than it takes, at the TWAP (Req 11.8). */
export const MAX_TWAP_SHORTFALL = 0.05;

/** A quote from the Trading API, or from the direct route when there is no key. */
export type SwapQuote = ClassicQuote | DirectQuote;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
export function newActionId(): string {
  return `pa_${[...randomBytes(12)].map((b) => BASE32[b % 32]).join("")}`;
}

export interface SwapRequest {
  tokenIn: string;
  tokenOut: string;
  /** Human-readable amount of tokenIn (exactIn) or tokenOut (exactOut), e.g. "0.5". */
  amount: string;
  side: "exactIn" | "exactOut";
  slippageBps?: number;
}

/** Everything the Policy needs about a prepared action, recomputed before signing. */
export async function policyCheck(
  app: App,
  a: Pick<
    PendingAction,
    "profileId" | "account" | "steps" | "decoded" | "expiresAt" | "summary" | "quote"
  >,
  sim: SimResult,
  tokenIn: TokenInfo,
): Promise<ReturnType<typeof evaluate>> {
  const { client, profile } = await app.activeChain();
  const outflow = -(sim.deltas[tokenIn.address] ?? 0n);
  const input: PolicyInput = {
    policy: app.policy(),
    profile,
    account: a.account,
    now: Date.now(),
    action: {
      steps: a.steps.map((s, i) => ({ to: s.to, decoded: a.decoded[i] as DecodedStep })),
      quotedOut: a.quote?.amountOut ?? a.summary.amountOut,
      tokenIn: a.summary.tokenIn,
      tokenOut: a.summary.tokenOut,
      expiresAt: a.expiresAt,
    },
    sim,
    outflowUsdTwap: await twapValueUsd(
      client,
      profile,
      tokenIn,
      outflow > 0n ? outflow : a.summary.amountIn,
    ),
    spentLast24hUsd: app.store.spentSince(Date.now() - DAY_MS),
  };
  return evaluate(input);
}

/**
 * The TWAP check on a direct quote, both sides valued in USD at the 30-minute TWAP (Req 11.8):
 * - "unvalued" when either side has no usable value. The Policy values only the input, so a
 *   missing output value would otherwise leave the output unchecked;
 * - "offPrice" when the output is worth more than 5% less than the input;
 * - null when the quote passes.
 */
export function twapCheck(
  valueIn: number | null,
  valueOut: number | null,
): { refuse: "unvalued" } | { refuse: "offPrice"; shortfallPct: number } | null {
  if (valueIn === null || valueOut === null) return { refuse: "unvalued" };
  if (!Number.isFinite(valueIn) || !Number.isFinite(valueOut) || !(valueIn > 0)) {
    return { refuse: "unvalued" };
  }
  // Compared as a product, so exactly 5% short passes despite float rounding.
  if (valueOut < valueIn * (1 - MAX_TWAP_SHORTFALL)) {
    return {
      refuse: "offPrice",
      shortfallPct: Number(((1 - valueOut / valueIn) * 100).toFixed(1)),
    };
  }
  return null;
}

/**
 * Refuse a direct quote that returns much less value than it takes at the 30-minute TWAP (a thin
 * or manipulated pool), or that cannot be valued on both sides.
 */
async function refuseOffPrice(
  client: PublicClient,
  profile: ChainProfile,
  tokenIn: TokenInfo,
  tokenOut: TokenInfo,
  q: SwapQuote,
): Promise<void> {
  const [valueIn, valueOut] = await Promise.all([
    twapValueUsd(client, profile, tokenIn, q.amountIn),
    twapValueUsd(client, profile, tokenOut, q.amountOut),
  ]);
  const verdict = twapCheck(valueIn, valueOut);
  if (verdict?.refuse === "unvalued") {
    const missing = [
      valueIn === null ? tokenIn.symbol : null,
      valueOut === null ? tokenOut.symbol : null,
    ]
      .filter((s) => s !== null)
      .join(" and ");
    throw new AppError(
      "UnavailableOnChain",
      `${missing || "this pair"} has no 30-minute average price the app could read, so this quote cannot be checked against it. Without a Trading API key, both sides of a swap need one. Try again, or set a Trading API key.`,
    );
  }
  if (verdict?.refuse === "offPrice") {
    throw new AppError(
      "UnavailableOnChain",
      `the best Uniswap v3 route returns ${verdict.shortfallPct}% less value than it takes at the 30-minute average price, more than the ${MAX_TWAP_SHORTFALL * 100}% allowed without the Trading API. The pools may be thin or pushed off price; try a smaller amount, or set a Trading API key for wider routing.`,
      { shortfallPct: verdict.shortfallPct },
    );
  }
}

/**
 * A quote for a swap request, with the resolved tokens and the slippage actually used. It comes
 * from the Trading API when the owner has set a key and the API serves the chain, and from the
 * direct route (Uniswap v3 pools, quoted onchain) otherwise.
 */
export async function quoteSwap(app: App, req: SwapRequest) {
  const account = app.wallet.account();
  if (!account) throw new AppError("BadRequest", "no wallet is set up");
  const chain = await app.activeChain();
  const { client, profile } = chain;
  const [tokenIn, tokenOut] = await Promise.all([
    resolveToken(client, profile, req.tokenIn),
    resolveToken(client, profile, req.tokenOut),
  ]);
  if (tokenIn.address === tokenOut.address)
    throw new AppError("BadRequest", "tokenIn and tokenOut are the same");
  const exactIn = req.side === "exactIn";
  let amount: bigint;
  try {
    amount = parseUnits(req.amount, exactIn ? tokenIn.decimals : tokenOut.decimals);
  } catch {
    throw new AppError("BadRequest", `"${req.amount}" is not a valid amount`);
  }
  if (amount <= 0n) throw new AppError("BadRequest", "the amount must be positive");

  const policy = app.policy();
  const slippageBps = Math.min(req.slippageBps ?? policy.maxSlippageBps, policy.maxSlippageBps);
  const input: QuoteInput = {
    type: exactIn ? "EXACT_INPUT" : "EXACT_OUTPUT",
    amount,
    tokenIn: tokenIn.address,
    tokenOut: tokenOut.address,
    chainId: profile.chainId,
    swapper: account,
    slippageBps,
  };
  const api = profile.uniswap.tradingApi ? app.tradingApi() : null;
  let quote: SwapQuote;
  if (api) {
    quote = await api.quote(input);
  } else {
    quote = await quoteDirect(client, profile, input);
    await refuseOffPrice(client, profile, tokenIn, tokenOut, quote);
  }
  return { account, ...chain, api, tokenIn, tokenOut, slippageBps, quote };
}

/**
 * Build a swap as a Pending Action: quote it, assemble the approval, permit and swap transactions
 * (from the Trading API, or built here for the direct route), decode and check each, simulate them
 * as one bundle, and evaluate the Policy. Nothing is signed here.
 */
export async function prepareSwap(
  app: App,
  req: SwapRequest,
  sessionId: string | null,
): Promise<PendingAction> {
  const { account, client, profile, api, tokenIn, tokenOut, quote } = await quoteSwap(app, req);

  const steps: TxRequest[] = [];
  let swap: TxRequest;
  if (quote.source === "tradingApi") {
    if (!api) throw new AppError("UpstreamError", "the Trading API client is missing");
    if (tokenIn.address !== "0x0000000000000000000000000000000000000000") {
      const approval = await api.checkApproval({
        walletAddress: account,
        token: tokenIn.address,
        amount: quote.maximumIn,
        chainId: profile.chainId,
      });
      if (approval.cancel) steps.push(approval.cancel);
      if (approval.approval) steps.push(approval.approval);
    }
    if (quote.permitTransaction) steps.push(quote.permitTransaction);
    swap = await api.swap({ quote });
  } else {
    const nowS = BigInt(Math.floor(Date.now() / 1000));
    const deadline = nowS + DIRECT_DEADLINE_S;
    steps.push(
      ...(await directApprovals(client, profile, {
        account,
        token: tokenIn.address,
        amount: quote.maximumIn,
        deadline,
        now: nowS,
      })),
    );
    swap = buildDirectSwap(profile, quote, { account, deadline });
  }
  if (
    swap.to !== profile.uniswap.universalRouter.address ||
    swap.from !== account ||
    swap.chainId !== profile.chainId
  ) {
    throw new AppError(
      "UnknownCall",
      "the swap transaction does not target the pinned router for this account and chain",
    );
  }
  steps.push(swap);
  for (const s of steps) {
    if (s.from !== account) throw new AppError("UnknownCall", "a step is not from this account");
  }
  const decoded = steps.map((s) => decodeStep(profile, s));
  const routerStep = decoded.at(-1);
  const deadlineMs =
    routerStep?.kind === "routerExecute"
      ? Number(routerStep.deadline) * 1000
      : Number.POSITIVE_INFINITY;
  const now = Date.now();
  const expiresAt = Math.min(now + ACTION_TTL_MS, deadlineMs - 30_000);

  const sim = await simulateBundle(client, profile, account, steps);
  const base = {
    id: newActionId(),
    sessionId,
    profileId: profile.id,
    account,
    kind: "swap" as const,
    summary: {
      side: req.side,
      tokenIn: tokenIn.address,
      tokenOut: tokenOut.address,
      symbolIn: tokenIn.symbol,
      symbolOut: tokenOut.symbol,
      decimalsIn: tokenIn.decimals,
      decimalsOut: tokenOut.decimals,
      amountIn: quote.amountIn,
      amountOut: quote.amountOut,
      minimumOut: quote.minimumOut,
      priceImpactPct: quote.priceImpactPct,
      gasFeeUsd: quote.gasFeeUsd,
      route:
        quote.routeString ??
        (routerStep?.kind === "routerExecute"
          ? routerCommandNames(routerStep.commands).join(" → ")
          : null),
      source: quote.source,
    },
    steps,
    decoded,
    quote: {
      requestId: quote.source === "tradingApi" ? quote.requestId : null,
      amountOut: quote.amountOut,
    },
    sim,
    createdAt: now,
    expiresAt,
    txHashes: [],
  };
  const policyResult = await policyCheck(app, base, sim, tokenIn);
  return { ...base, policy: policyResult, status: "prepared" };
}

/** Look up token info for an action's input, for the pre-signing re-check. */
export async function tokenInOf(app: App, a: PendingAction): Promise<TokenInfo> {
  const { client, profile } = await app.activeChain();
  return resolveToken(client, profile, a.summary.tokenIn as Address);
}
