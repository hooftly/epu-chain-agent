import { AppError, type ErrorCode, toJson } from "@epu-chain/shared";
import type { z } from "zod";
import type { TokenKind } from "./auth/tokens.ts";

/** Who may call a route: nobody in particular, or holders of one token kind. */
export type RouteAuth = "none" | TokenKind;

export interface RequestContext {
  req: Request;
  url: URL;
  params: Record<string, string>;
  /** Session id bound to a session or relay token. */
  sessionId: string | null;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  auth: RouteAuth;
  handler: (ctx: RequestContext) => Response | Promise<Response>;
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(toJson(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

const STATUS: Record<ErrorCode, number> = {
  BadRequest: 400,
  EmptyPassword: 400,
  InvalidProfile: 400,
  Unauthorized: 401,
  WrongPassword: 403,
  Forbidden: 403,
  UnknownProfile: 404,
  KeystoreExists: 409,
  ChainIdMismatch: 409,
  UnavailableOnChain: 409,
  Expired: 410,
  NonClassicRouting: 422,
  TypedDataRequired: 422,
  UnknownCall: 422,
  PolicyRefused: 422,
  Sealed: 423,
  Locked: 423,
  UpstreamError: 502,
};

/** Replace any secret value that slipped into a message. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join("[redacted]");
  return out;
}

/** The JSON error envelope. Unexpected errors are reported without their message. */
export function errorResponse(err: unknown, secrets: readonly string[]): Response {
  if (err instanceof AppError) {
    return json(
      { error: { code: err.code, message: redact(err.message, secrets) } },
      STATUS[err.code] ?? 400,
    );
  }
  return json({ error: { code: "Internal", message: "internal error" } }, 500);
}

const MAX_BODY = 1_000_000;

/** Parse a JSON body against a schema; anything else is a 400. */
export async function readJson<S extends z.ZodType>(req: Request, schema: S): Promise<z.output<S>> {
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) throw new AppError("BadRequest", "request body too large");
  const text = await req.text();
  if (text.length > MAX_BODY) throw new AppError("BadRequest", "request body too large");
  let raw: unknown;
  try {
    raw = text.length ? JSON.parse(text) : {};
  } catch {
    throw new AppError("BadRequest", "request body is not JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues.map((i) => i.path.join(".") || "(body)").join(", ");
    throw new AppError("BadRequest", `invalid request: ${where}`);
  }
  return parsed.data;
}

/** Match `/a/:id/b` against a path; returns the params or null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/");
  const a = path.split("/");
  if (p.length !== a.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    const seg = p[i] as string;
    const val = a[i] as string;
    if (seg.startsWith(":")) {
      if (!val) return null;
      params[seg.slice(1)] = decodeURIComponent(val);
    } else if (seg !== val) {
      return null;
    }
  }
  return params;
}
