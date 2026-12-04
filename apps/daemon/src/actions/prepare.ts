import { randomBytes } from "node:crypto";
import { evaluate, type PolicyInput } from "@epu-chain/policy";
import {
  type Address,
  AppError,
  type DecodedStep,
  type PendingAction,
  type SimResult,
  type TokenInfo,
  type TxRequest,
} from "@epu-chain/shared";
import { decodeStep, routerCommandNames } from "@epu-chain/uniswap";
import { parseUnits } from "viem";
import type { App } from "../app.ts";
import { simulateBundle } from "./simulate.ts";
import { resolveToken } from "./tokens.ts";
import { twapValueUsd } from "./valuation.ts";

export const ACTION_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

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

/** A quote for a swap request, with the resolved tokens and the slippage actually used. */
export async function quoteSwap(app: App, req: SwapRequest) {
  const account = app.wallet.account();
  if (!account) throw new AppError("BadRequest", "no wallet is set up");
  const chain = await app.activeChain();
  const { client, profile } = chain;
  if (!profile.uniswap.tradingApi)
    throw new AppError("UnavailableOnChain", `swaps are not available on ${profile.name}`);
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
  const api = app.tradingApi();
  const quote = await api.quote({
    type: exactIn ? "EXACT_INPUT" : "EXACT_OUTPUT",
    amount,
    tokenIn: tokenIn.address,
    tokenOut: tokenOut.address,
    chainId: profile.chainId,
    swapper: account,
    slippageBps,
  });
  return { account, ...chain, api, tokenIn, tokenOut, slippageBps, quote };
}

/**
 * Build a swap as a Pending Action: quote through the Trading API, assemble the approval, permit
 * and swap transactions, decode and check each, simulate them as one bundle, and evaluate the
 * Policy. Nothing is signed here.
 */
export async function prepareSwap(
  app: App,
  req: SwapRequest,
  sessionId: string | null,
): Promise<PendingAction> {
  const { account, client, profile, api, tokenIn, tokenOut, quote } = await quoteSwap(app, req);

  const steps: TxRequest[] = [];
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
  const swap = await api.swap({ quote });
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
    },
    steps,
    decoded,
    quote: { requestId: quote.requestId, amountOut: quote.amountOut },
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
