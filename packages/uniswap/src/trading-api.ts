import { type Address, AppError, TxRequest } from "@epu-chain/shared";
import { getAddress } from "viem";
import { z } from "zod";

export const TRADING_API_BASE = "https://trade-api.gateway.uniswap.org/v1";
export const UNIVERSAL_ROUTER_VERSION = "2.1.2";
const BACKOFF_MS = [500, 1_000, 2_000];
const QUOTE_CACHE_MS = 15_000;

/** Integers arrive as decimal strings ("177485") or hex ("0x2386f26fc10000"). */
const ApiInt = z.union([z.string(), z.number()]).transform((v, ctx) => {
  try {
    return BigInt(v);
  } catch {
    ctx.addIssue({ code: "custom", message: `not an integer: ${v}` });
    return z.NEVER;
  }
});

const ApiTx = z
  .object({
    to: z.string(),
    from: z.string(),
    data: z.string(),
    value: ApiInt.optional(),
    chainId: z.number(),
    gasLimit: ApiInt.optional(),
  })
  .transform(
    (t): TxRequest =>
      TxRequest.parse({
        to: t.to,
        from: t.from,
        data: t.data,
        value: t.value ?? 0n,
        chainId: t.chainId,
        gasLimit: t.gasLimit,
      }),
  );

const CheckApprovalResponse = z.object({
  requestId: z.string().optional(),
  approval: ApiTx.nullable().optional(),
  cancel: ApiTx.nullable().optional(),
});

const QuoteBody = z.looseObject({
  tradeType: z.enum(["EXACT_INPUT", "EXACT_OUTPUT"]),
  input: z.looseObject({ amount: ApiInt, token: z.string(), maximumAmount: ApiInt.optional() }),
  output: z.looseObject({
    amount: ApiInt,
    token: z.string(),
    recipient: z.string().optional(),
    minimumAmount: ApiInt.optional(),
  }),
  slippage: z.number().optional(),
  priceImpact: z.number().nullable().optional(),
  gasFeeUSD: z.string().nullable().optional(),
  routeString: z.string().nullable().optional(),
  blockNumber: ApiInt.nullable().optional(),
});

const QuoteResponse = z.object({
  requestId: z.string(),
  routing: z.string(),
  permitData: z.unknown().optional(),
  permitTransaction: ApiTx.nullable().optional(),
  quote: z.unknown(),
});

const SwapResponse = z.object({ requestId: z.string().optional(), swap: ApiTx });

const ErrorBody = z.object({ errorCode: z.string().optional(), detail: z.string().optional() });

export interface QuoteInput {
  type: "EXACT_INPUT" | "EXACT_OUTPUT";
  amount: bigint;
  tokenIn: Address;
  tokenOut: Address;
  chainId: number;
  swapper: Address;
  slippageBps: number;
}

export interface ClassicQuote {
  source: "tradingApi";
  requestId: string;
  routing: "CLASSIC";
  tradeType: "EXACT_INPUT" | "EXACT_OUTPUT";
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  /** Lowest output the swap accepts (EXACT_INPUT); equals amountOut for EXACT_OUTPUT. */
  minimumOut: bigint;
  /** Highest input the swap may take (EXACT_OUTPUT); equals amountIn for EXACT_INPUT. */
  maximumIn: bigint;
  recipient: Address | null;
  priceImpactPct: number | null;
  gasFeeUsd: string | null;
  routeString: string | null;
  /** Onchain Permit2.approve the swap needs first, if any. */
  permitTransaction: TxRequest | null;
  blockNumber: bigint | null;
  /** The quote object exactly as returned, to send back to /swap. */
  raw: unknown;
}

export interface TradingApiOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function addr(v: string): Address {
  return getAddress(v);
}

/** Client for the Uniswap Trading API, limited to classic routing with onchain approvals. */
export class TradingApi {
  readonly #key: string;
  readonly #base: string;
  readonly #fetch: NonNullable<TradingApiOptions["fetch"]>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #cache = new Map<string, { at: number; quote: Promise<ClassicQuote> }>();

  constructor(opts: TradingApiOptions) {
    if (!opts.apiKey) throw new AppError("BadRequest", "a Trading API key is required");
    this.#key = opts.apiKey;
    this.#base = opts.baseUrl ?? TRADING_API_BASE;
    this.#fetch = opts.fetch ?? ((url, init) => fetch(url, init));
    this.#sleep = opts.sleep ?? ((ms) => Bun.sleep(ms));
    this.#now = opts.now ?? Date.now;
  }

  async #post(path: string, body: unknown): Promise<unknown> {
    const init: RequestInit = {
      method: "POST",
      headers: {
        "x-api-key": this.#key,
        "content-type": "application/json",
        accept: "application/json",
        "x-universal-router-version": UNIVERSAL_ROUTER_VERSION,
      },
      body: JSON.stringify(body),
    };
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetch(`${this.#base}${path}`, init);
      } catch {
        throw new AppError("UpstreamError", `Trading API ${path} could not be reached`);
      }
      if (res.status === 429 && attempt < BACKOFF_MS.length) {
        await this.#sleep(BACKOFF_MS[attempt] as number);
        continue;
      }
      const text = await res.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        // Fall through with json = null; reported below.
      }
      if (!res.ok) {
        const err = ErrorBody.safeParse(json);
        const errorCode = err.success ? err.data.errorCode : undefined;
        const detail = err.success ? err.data.detail : undefined;
        throw new AppError(
          "UpstreamError",
          `Trading API ${path} failed (${res.status}${errorCode ? ` ${errorCode}` : ""})${detail ? `: ${detail}` : ""}`,
          { status: res.status, errorCode: errorCode ?? null },
        );
      }
      const version = res.headers.get("x-universal-router-version");
      if (version !== null && version !== UNIVERSAL_ROUTER_VERSION) {
        throw new AppError(
          "UpstreamError",
          `Trading API answered for router ${version}, expected ${UNIVERSAL_ROUTER_VERSION}`,
        );
      }
      if (json === null)
        throw new AppError("UpstreamError", `Trading API ${path} returned a non-JSON body`);
      return json;
    }
  }

  /** The approval (and allowance reset, for tokens like USDT) an ERC-20 input needs for Permit2. */
  async checkApproval(i: {
    walletAddress: Address;
    token: Address;
    amount: bigint;
    chainId: number;
  }): Promise<{ approval: TxRequest | null; cancel: TxRequest | null }> {
    const json = await this.#post("/check_approval", {
      walletAddress: i.walletAddress,
      token: i.token,
      amount: i.amount.toString(),
      chainId: i.chainId,
    });
    const r = CheckApprovalResponse.parse(json);
    return { approval: r.approval ?? null, cancel: r.cancel ?? null };
  }

  /** A classic-routed quote whose approvals are onchain transactions. Cached for 15 seconds. */
  quote(i: QuoteInput): Promise<ClassicQuote> {
    if (!Number.isInteger(i.slippageBps) || i.slippageBps < 0 || i.slippageBps > 10_000) {
      return Promise.reject(new AppError("BadRequest", "slippage must be 0–10000 bps"));
    }
    const body = {
      type: i.type,
      amount: i.amount.toString(),
      tokenInChainId: i.chainId,
      tokenOutChainId: i.chainId,
      tokenIn: i.tokenIn,
      tokenOut: i.tokenOut,
      swapper: i.swapper,
      slippageTolerance: i.slippageBps / 100,
      routingPreference: "BEST_PRICE",
      protocols: ["V2", "V3", "V4"],
      generatePermitAsTransaction: true,
      permitAmount: "EXACT",
    };
    const key = JSON.stringify(body);
    const now = this.#now();
    for (const [k, v] of this.#cache) if (now - v.at >= QUOTE_CACHE_MS) this.#cache.delete(k);
    const hit = this.#cache.get(key);
    if (hit) return hit.quote;
    const quote = this.#post("/quote", body).then(parseQuote);
    this.#cache.set(key, { at: now, quote });
    quote.catch(() => this.#cache.delete(key));
    return quote;
  }

  /**
   * The swap transaction for a quote. The API ignores a requested deadline and always encodes about
   * 30 minutes ahead, so callers read the router deadline from the decoded calldata instead.
   */
  async swap(i: { quote: ClassicQuote }): Promise<TxRequest> {
    const json = await this.#post("/swap", { quote: i.quote.raw, refreshGasPrice: true });
    return SwapResponse.parse(json).swap;
  }
}

/** Validate a /quote response and keep only classic routes with onchain approvals. */
export function parseQuote(json: unknown): ClassicQuote {
  const r = QuoteResponse.parse(json);
  if (r.routing !== "CLASSIC") {
    throw new AppError(
      "NonClassicRouting",
      `the Trading API offered ${r.routing} routing; only CLASSIC is accepted`,
      {
        routing: r.routing,
      },
    );
  }
  if (r.permitData !== null && r.permitData !== undefined) {
    throw new AppError(
      "TypedDataRequired",
      "the quote needs a typed-data signature, which this app never signs",
    );
  }
  const q = QuoteBody.parse(r.quote);
  return {
    source: "tradingApi",
    requestId: r.requestId,
    routing: "CLASSIC",
    tradeType: q.tradeType,
    tokenIn: addr(q.input.token),
    tokenOut: addr(q.output.token),
    amountIn: q.input.amount,
    amountOut: q.output.amount,
    minimumOut: q.output.minimumAmount ?? q.output.amount,
    maximumIn: q.input.maximumAmount ?? q.input.amount,
    recipient: q.output.recipient ? addr(q.output.recipient) : null,
    priceImpactPct: q.priceImpact ?? null,
    gasFeeUsd: q.gasFeeUSD ?? null,
    routeString: q.routeString ?? null,
    permitTransaction: r.permitTransaction ?? null,
    blockNumber: q.blockNumber ?? null,
    raw: r.quote,
  };
}
