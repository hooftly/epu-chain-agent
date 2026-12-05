import { randomBytes } from "node:crypto";
import {
  countsTowardCaps,
  evaluate,
  intentOf,
  type PolicyInput,
  type PolicyResult,
} from "@epu-chain/policy";
import {
  type ActionOf,
  type Address,
  AppError,
  type ChainProfile,
  type DecodedStep,
  NATIVE_TOKEN,
  type PendingAction,
  type SimResult,
  type TokenInfo,
  type TokenLabels,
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
  type TradingApi,
} from "@epu-chain/uniswap";
import { formatUnits, type PublicClient, parseAbi, parseUnits } from "viem";
import type { App } from "../app.ts";
import { type ExpectedSpenders, simulateBundle } from "./simulate.ts";
import { nativeToken, resolveToken } from "./tokens.ts";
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

/** A Pending Action before it is simulated and checked. Distributes over the kinds. */
export type Draft = PendingAction extends infer A
  ? A extends PendingAction
    ? Omit<A, "sim" | "policy" | "status" | "tokens">
    : never
  : never;

/**
 * The spenders each kind may approve. A swap approves Permit2 for the token and the router
 * through Permit2. A liquidity action approves the v3 position manager, or Permit2 and then the
 * v4 PositionManager through it. Any approval from another kind is foreign (Req 23.7).
 */
export function spendersFor(a: Pick<PendingAction, "kind" | "summary">): ExpectedSpenders {
  if (a.kind === "swap") return {};
  if (a.kind === "liquidity") {
    const s = a.summary as Extract<PendingAction, { kind: "liquidity" }>["summary"];
    return s.version === "v3" ? { erc20: [s.manager], permit2: [] } : { permit2: [s.manager] };
  }
  return { erc20: [], permit2: [] };
}

/** ERC-721 `ownerOf`, which both position managers have. */
export const OWNER_OF_ABI = parseAbi(["function ownerOf(uint256) view returns (address)"]);

/**
 * The current owner of the position a liquidity action changes, for the Policy: anyone may add
 * to a v3 position, so the account must own it. Null when it cannot be read.
 */
async function positionOwner(app: App, a: Draft): Promise<Address | null | undefined> {
  if (a.kind !== "liquidity" || a.summary.tokenId === null) return undefined;
  const { client } = await app.activeChain();
  return client
    .readContract({
      address: a.summary.manager,
      abi: OWNER_OF_ABI,
      functionName: "ownerOf",
      args: [a.summary.tokenId],
    })
    .catch(() => null);
}

async function tokenFor(app: App, profile: ChainProfile, address: string): Promise<TokenInfo> {
  const { client } = await app.activeChain();
  if (address.toLowerCase() === NATIVE_TOKEN) return nativeToken(profile);
  return resolveToken(client, profile, address);
}

/**
 * The USD value an action counts toward the caps, at the 30-minute TWAP (Req 23.9): a swap's
 * input, a send's amount, or every outflow of a contract call. `usd` is what the Policy checks:
 * zero for kinds that count nothing, null when a counted outflow has no TWAP. `known` is the part
 * that could be valued, which is what a signed action adds to the day's spending, so an unpriced
 * outflow does not hide the priced ones.
 */
export async function capValueUsd(
  app: App,
  a: Pick<PendingAction, "kind" | "summary">,
  sim: SimResult,
): Promise<{ usd: number | null; known: number }> {
  if (!countsTowardCaps(a.kind)) return { usd: 0, known: 0 };
  const whole = (usd: number | null) => ({ usd, known: usd ?? 0 });
  const { client, profile } = await app.activeChain();
  const value = async (address: string, amount: bigint) => {
    const token = await tokenFor(app, profile, address).catch(() => null);
    return token ? twapValueUsd(client, profile, token, amount) : null;
  };
  const delta = (address: string) =>
    Object.entries(sim.deltas).find(([k]) => k.toLowerCase() === address.toLowerCase())?.[1] ?? 0n;
  switch (a.kind) {
    case "swap": {
      const s = a.summary as Extract<PendingAction, { kind: "swap" }>["summary"];
      const outflow = -delta(s.tokenIn);
      return whole(await value(s.tokenIn, outflow > 0n ? outflow : s.amountIn));
    }
    case "send": {
      const s = a.summary as Extract<PendingAction, { kind: "send" }>["summary"];
      const outflow = -delta(s.token);
      // The larger of what leaves and what was asked for.
      // biome-ignore lint/complexity/useMathMinMax: bigints, which Math.max does not take
      const counted = outflow > s.amount ? outflow : s.amount;
      return whole(await value(s.token, counted));
    }
    default: {
      let known = 0;
      let unvalued = false;
      for (const [token, d] of Object.entries(sim.deltas)) {
        if (d >= 0n) continue;
        const v = await value(token, -d);
        if (v === null) unvalued = true;
        else known += v;
      }
      return { usd: unvalued ? null : known, known };
    }
  }
}

/**
 * USD value of an amount of a token, quoted into the profile's reference stablecoin (taken as one
 * dollar) from the source a swap would use. Null when it cannot be quoted.
 */
export async function quoteValueUsd(
  app: App,
  swapper: Address,
  token: Address,
  decimals: number,
  amount: bigint,
): Promise<number | null> {
  if (amount <= 0n) return 0;
  const { client, profile } = await app.activeChain();
  const stable = profile.tokens.find(
    (t) => t.address.toLowerCase() === profile.referenceStable.toLowerCase(),
  );
  if (!stable) return null;
  if (token.toLowerCase() === stable.address.toLowerCase())
    return Number(formatUnits(amount, decimals));
  try {
    const q = await marketQuote(app, client, profile, swapper, token, stable.address, amount);
    return Number(formatUnits(q.amountOut, stable.decimals));
  } catch {
    return null;
  }
}

/**
 * For a deposit into a liquidity position, the USD value of the most it may take, for the
 * Autopilot deposit limit; null when it cannot be valued, and zero for any other action.
 */
export async function depositValueUsd(
  app: App,
  a: Pick<PendingAction, "kind" | "summary" | "account">,
): Promise<number | null> {
  if (a.kind !== "liquidity") return 0;
  const s = a.summary as Extract<PendingAction, { kind: "liquidity" }>["summary"];
  if (s.op !== "open" && s.op !== "add") return 0;
  const [v0, v1] = await Promise.all([
    quoteValueUsd(app, a.account, s.token0, s.decimals0, BigInt(s.amount0Max)),
    quoteValueUsd(app, a.account, s.token1, s.decimals1, BigInt(s.amount1Max)),
  ]);
  return v0 === null || v1 === null ? null : v0 + v1;
}

/** Run the Policy on an action, as prepared or just before signing, with the value it counts. */
export async function policyCheck(
  app: App,
  a: Draft,
  sim: SimResult,
): Promise<{
  result: PolicyResult;
  capUsd: number | null;
  spentUsd: number;
  depositUsd: number | null;
}> {
  const { profile } = await app.activeChain();
  const { usd: capUsd, known: spentUsd } = await capValueUsd(app, a, sim);
  const depositUsd = await depositValueUsd(app, a as PendingAction);
  const input: PolicyInput = {
    policy: app.policy(),
    profile,
    account: a.account,
    now: Date.now(),
    action: {
      steps: a.steps.map((s, i) => ({ to: s.to, decoded: a.decoded[i] as DecodedStep })),
      intent: intentOf(a as PendingAction),
      expiresAt: a.expiresAt,
    },
    sim,
    outflowUsdTwap: capUsd,
    spentLast24hUsd: app.store.spentSince(Date.now() - DAY_MS),
    depositUsd,
    depositedLast24hUsd: app.store.depositedSince(Date.now() - DAY_MS),
    positionOwner: await positionOwner(app, a),
  };
  return { result: evaluate(input), capUsd, spentUsd, depositUsd };
}

/** Symbol and decimals for every token an action names or its simulation moves. */
export async function labelTokens(app: App, addresses: readonly string[]): Promise<TokenLabels> {
  const { profile } = await app.activeChain();
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  const entries = await Promise.all(
    unique.map(async (a) => {
      const t = await tokenFor(app, profile, a).catch(() => null);
      const listed =
        a === NATIVE_TOKEN || profile.tokens.some((k) => k.address.toLowerCase() === a);
      return t ? ([t.address, { symbol: t.symbol, decimals: t.decimals, listed }] as const) : null;
    }),
  );
  return Object.fromEntries(entries.filter((e) => e !== null));
}

/** Tokens a draft names, for its card: from its summary and decoded steps. */
function namedTokens(d: Draft): string[] {
  const out: string[] = [];
  switch (d.kind) {
    case "swap":
      out.push(d.summary.tokenIn, d.summary.tokenOut);
      break;
    case "send":
    case "revoke":
      out.push(d.summary.token);
      break;
    case "wrap":
    case "unwrap":
      out.push(NATIVE_TOKEN);
      break;
    case "liquidity":
      out.push(d.summary.token0, d.summary.token1);
      break;
    default:
      break;
  }
  for (const s of d.decoded) {
    if (s.kind === "erc20Approve" || s.kind === "permit2Approve") out.push(s.token);
    if (s.kind === "erc20Transfer") out.push(s.token);
  }
  return out;
}

/**
 * Simulate a draft as one bundle, label its tokens and run the Policy. Every Prepare Tool ends
 * here, so every kind gets the same checks. Nothing is signed.
 */
export async function finishAction<D extends Draft>(
  app: App,
  draft: D,
): Promise<ActionOf<D["kind"]>> {
  const { client, profile } = await app.activeChain();
  for (const s of draft.steps) {
    if (s.from !== draft.account)
      throw new AppError("UnknownCall", "a step is not from this account");
    if (s.chainId !== profile.chainId)
      throw new AppError("ChainIdMismatch", "a step is for another chain");
  }
  const sim = await simulateBundle(client, profile, draft.account, draft.steps, spendersFor(draft));
  const tokens = await labelTokens(app, [...namedTokens(draft), ...Object.keys(sim.deltas)]);
  const { result } = await policyCheck(app, draft, sim);
  return { ...draft, sim, tokens, policy: result, status: "prepared" } as unknown as ActionOf<
    D["kind"]
  >;
}

/** Parse a human amount such as "0.5" into base units, refusing bad input and, unless allowed, zero. */
export function parseAmount(amount: string, decimals: number, allowZero = false): bigint {
  let n: bigint;
  try {
    n = parseUnits(amount, decimals);
  } catch {
    throw new AppError("BadRequest", `"${amount}" is not a valid amount`);
  }
  if (n < 0n || (n === 0n && !allowZero)) {
    throw new AppError("BadRequest", "the amount must be positive");
  }
  return n;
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
 * The Trading API client to quote with, or null for the direct route: when no key is set, when the
 * API does not serve the chain, and always on a fork (see quoteSwap).
 */
export function tradingApiFor(app: App, profile: ChainProfile): TradingApi | null {
  return profile.uniswap.tradingApi && !profile.fork ? app.tradingApi() : null;
}

/**
 * What the market gives for `amountIn` of `tokenIn`, from the source a swap would use: the best
 * route the Trading API or the direct route finds. Used as the market price a liquidity deposit's
 * pool is checked against (Req 24.7).
 */
export async function marketQuote(
  app: App,
  client: PublicClient,
  profile: ChainProfile,
  swapper: Address,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<{ amountOut: bigint; source: "tradingApi" | "direct" }> {
  const input: QuoteInput = {
    type: "EXACT_INPUT",
    amount: amountIn,
    tokenIn,
    tokenOut,
    chainId: profile.chainId,
    swapper,
    slippageBps: app.policy().maxSlippageBps,
  };
  const api = tradingApiFor(app, profile);
  const q = api ? await api.quote(input) : await quoteDirect(client, profile, input);
  return { amountOut: q.amountOut, source: q.source };
}

/**
 * A quote for a swap request, with the resolved tokens and the slippage actually used. It comes
 * from the Trading API when the owner has set a key and the API serves the chain, and from the
 * direct route (Uniswap v3 pools, quoted onchain) otherwise. A fork always uses the direct route:
 * the Trading API routes against live mainnet, which a fork drifts from as soon as anything
 * trades on it, so its routes can revert there.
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
  const api = tradingApiFor(app, profile);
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
): Promise<ActionOf<"swap">> {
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
  const decoded = steps.map((s) => decodeStep(profile, s));
  const routerStep = decoded.at(-1);
  const deadlineMs =
    routerStep?.kind === "routerExecute"
      ? Number(routerStep.deadline) * 1000
      : Number.POSITIVE_INFINITY;
  const now = Date.now();
  const expiresAt = Math.min(now + ACTION_TTL_MS, deadlineMs - 30_000);

  const draft = {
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
    createdAt: now,
    expiresAt,
    txHashes: [],
  };
  return finishAction(app, draft);
}
