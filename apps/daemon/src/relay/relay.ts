import { AppError } from "@epu-chain/shared";
import type { App } from "../app.ts";
import type { Route } from "../http.ts";

/** Anthropic's API, as the base its clients put before `/messages`. */
export const ANTHROPIC_API = "https://api.anthropic.com/v1";

/**
 * Where a session's model traffic goes. `base` is the URL a client of that API would use as its
 * base, ending in `/v1`; the relay appends the allowed path after `/relay/<family>/v1`.
 */
export type Upstream =
  | { kind: "anthropic"; base: string; keyName: "anthropic.apiKey" }
  | { kind: "openai-compatible"; base: string; keyName?: `openai.${string}.apiKey` };

type Family = "anthropic" | "openai";

/** The only paths the relay forwards (Property 12). */
export const RELAY_PATHS: readonly { family: Family; method: "GET" | "POST"; path: string }[] = [
  { family: "anthropic", method: "POST", path: "/messages" },
  { family: "anthropic", method: "POST", path: "/messages/count_tokens" },
  { family: "openai", method: "POST", path: "/chat/completions" },
  { family: "openai", method: "GET", path: "/models" },
];

/** Request headers never forwarded: our token, connection details and browser context. */
const DROP_REQUEST = new Set([
  "authorization",
  "x-api-key",
  "host",
  "cookie",
  "origin",
  "referer",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  "forwarded",
]);

/** Response headers not passed back; the body is re-streamed already decoded. */
const DROP_RESPONSE = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "set-cookie",
]);

const MAX_BODY = 32 * 1024 * 1024;

function forwardHeaders(req: Request): Headers {
  const out = new Headers();
  for (const [name, value] of req.headers) {
    const n = name.toLowerCase();
    if (DROP_REQUEST.has(n) || n.startsWith("x-forwarded-") || n.startsWith("x-epu-")) continue;
    out.set(n, value);
  }
  return out;
}

/** An error body larger than this is cut before it is checked and returned. */
const MAX_ERROR_BODY = 256 * 1024;

function responseHeaders(res: Response, secrets: readonly string[]): Headers {
  const out = new Headers();
  for (const [name, value] of res.headers) {
    if (DROP_RESPONSE.has(name.toLowerCase())) continue;
    // A header that echoes a credential is dropped.
    if (secrets.some((s) => s.length >= 8 && value.includes(s))) continue;
    out.set(name, value);
  }
  out.set("cache-control", "no-store");
  return out;
}

/**
 * The model relay. A Relay Token maps to one session's upstream; the request goes there with the
 * credential taken from the vault, and a successful response streams back unchanged. An error
 * response is read whole and any Secret in it redacted first: providers often quote the key they
 * were sent, and the Harness would pass that text on to the model. Nothing about the request
 * body, response body or credentials is logged.
 */
export function relayRoutes(
  app: App,
  opts: { fetch?: (url: string, init: RequestInit) => Promise<Response> } = {},
): Route[] {
  const send = opts.fetch ?? ((url: string, init: RequestInit) => fetch(url, init));
  return RELAY_PATHS.map(({ family, method, path }) => ({
    method,
    path: `/relay/${family}/v1${path}`,
    auth: "relay" as const,
    handler: async ({ req, url, sessionId }) => {
      const upstream = sessionId ? app.relayUpstream(sessionId) : null;
      if (!upstream) throw new AppError("Unauthorized", "the session has ended");
      const wanted = family === "anthropic" ? "anthropic" : "openai-compatible";
      if (upstream.kind !== wanted) {
        throw new AppError("Forbidden", "this relay token is for a different provider");
      }
      const headers = forwardHeaders(req);
      if (upstream.keyName) {
        const key = app.wallet.vault().get(upstream.keyName);
        if (!key) throw new AppError("BadRequest", `set the ${upstream.keyName} secret first`);
        if (upstream.kind === "anthropic") headers.set("x-api-key", key);
        else headers.set("authorization", `Bearer ${key}`);
      }
      let body: ArrayBuffer | undefined;
      if (method === "POST") {
        body = await req.arrayBuffer();
        if (body.byteLength > MAX_BODY) throw new AppError("BadRequest", "request body too large");
      }
      const target = `${upstream.base.replace(/\/+$/, "")}${path}${url.search}`;
      let res: Response;
      try {
        res = await send(target, {
          method,
          headers,
          body,
          redirect: "manual",
          signal: req.signal,
        });
      } catch {
        throw new AppError("UpstreamError", "the model provider could not be reached");
      }
      if (res.status >= 300 && res.status < 400) {
        // Never send a client on to another host; the relay forwards only to this upstream.
        await res.body?.cancel();
        throw new AppError("UpstreamError", "the model provider answered with a redirect");
      }
      const secrets = app.wallet.secretValues();
      const out = responseHeaders(res, secrets);
      if (res.ok) return new Response(res.body, { status: res.status, headers: out });
      const raw = await res.text().catch(() => "");
      return new Response(app.redactText(raw.slice(0, MAX_ERROR_BODY)), {
        status: res.status,
        headers: out,
      });
    },
  }));
}
