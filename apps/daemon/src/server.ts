import { AppError } from "@epu-chain/shared";
import { bearerOf, type TokenStore } from "./auth/tokens.ts";
import { errorResponse, json, matchPath, type Route } from "./http.ts";
import { serveStatic } from "./static.ts";

export interface ServerOptions {
  port: number;
  uiOrigins: string[];
  routes: Route[];
  tokens: TokenStore;
  /** Vault values, for scrubbing error messages. */
  secrets: () => readonly string[];
  log?: (line: Record<string, unknown>) => void;
  /** Folder of the built UI, served for GET requests outside the API. */
  staticDir?: string;
}

/**
 * Build the request handler: loopback Host and Origin checks, then the route table, where each
 * route accepts exactly one token family. A token of another family is refused everywhere, even
 * on open routes, so an agent's token never reaches owner routes (Property 2).
 */
export function createHandler(o: ServerOptions): (req: Request) => Promise<Response> {
  const hosts = new Set([`127.0.0.1:${o.port}`, `localhost:${o.port}`]);
  const origins = new Set(o.uiOrigins);
  const log = o.log ?? ((line) => console.log(JSON.stringify(line)));

  return async (req) => {
    const started = Date.now();
    const url = new URL(req.url);
    const seen: { sessionId: string | null } = { sessionId: null };
    let res: Response;
    try {
      res = await route(req, url, seen);
    } catch (e) {
      res = errorResponse(e, o.secrets());
    }
    // Method, path, session and status only: never bodies, query strings or headers.
    log({
      t: new Date(started).toISOString(),
      method: req.method,
      path: url.pathname,
      ...(seen.sessionId ? { session: seen.sessionId } : {}),
      status: res.status,
      ms: Date.now() - started,
    });
    return res;
  };

  async function route(
    req: Request,
    url: URL,
    seen: { sessionId: string | null },
  ): Promise<Response> {
    const host = req.headers.get("host");
    if (!host || !hosts.has(host))
      throw new AppError("Forbidden", "requests must address the loopback host");
    const origin = req.headers.get("origin");
    if (origin !== null && !origins.has(origin))
      throw new AppError("Forbidden", "cross-origin requests are refused");

    const candidates = o.routes.filter((r) => matchPath(r.path, url.pathname) !== null);
    if (candidates.length === 0) {
      if (req.method === "GET" && o.staticDir) {
        const page = serveStatic(o.staticDir, url.pathname);
        if (page) return page;
      }
      return json({ error: { code: "NotFound", message: "no such route" } }, 404);
    }
    const r = candidates.find((c) => c.method === req.method);
    if (!r)
      return json({ error: { code: "MethodNotAllowed", message: "method not allowed" } }, 405);

    // Clients of the Anthropic API send the key, here the Relay Token, in x-api-key.
    const bearer =
      r.auth === "relay" ? (bearerOf(req) ?? req.headers.get("x-api-key")) : bearerOf(req);
    const presented = o.tokens.kindOf(bearer);
    let sessionId: string | null = null;
    if (r.auth === "none") {
      if (presented === "session" || presented === "relay") {
        throw new AppError("Forbidden", "this token is not valid for this route");
      }
    } else {
      const ok = o.tokens.verify(r.auth, bearer);
      if (!ok) {
        if (presented !== null && presented !== r.auth) {
          throw new AppError("Forbidden", "this token is not valid for this route");
        }
        throw new AppError("Unauthorized", "a valid token is required");
      }
      sessionId = ok.sessionId;
      seen.sessionId = sessionId;
    }
    return r.handler({ req, url, params: matchPath(r.path, url.pathname) ?? {}, sessionId });
  }
}
