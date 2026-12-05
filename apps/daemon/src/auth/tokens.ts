import { createHash, randomBytes } from "node:crypto";

export type TokenKind = "owner" | "session" | "relay";

export const OWNER_IDLE_MS = 12 * 60 * 60 * 1000;

interface Entry {
  kind: TokenKind;
  sessionId: string | null;
  lastUsed: number;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/**
 * Bearer tokens for the three route families. Only SHA-256 hashes are kept, in memory, so a
 * restart signs everyone out. A token is accepted only for its own kind.
 */
export class TokenStore {
  readonly #entries = new Map<string, Entry>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  issue(kind: TokenKind, sessionId: string | null = null): string {
    const token = randomBytes(32).toString("base64url");
    this.#entries.set(hash(token), { kind, sessionId, lastUsed: this.#now() });
    return token;
  }

  /** The entry for a bearer token of the given kind, or null. Owner tokens expire after 12 hours idle. */
  verify(kind: TokenKind, bearer: string | null | undefined): { sessionId: string | null } | null {
    if (!bearer) return null;
    const h = hash(bearer);
    const entry = this.#entries.get(h);
    if (!entry) return null;
    if (entry.kind !== kind) return null;
    const now = this.#now();
    if (kind === "owner" && now - entry.lastUsed > OWNER_IDLE_MS) {
      this.#entries.delete(h);
      return null;
    }
    entry.lastUsed = now;
    return { sessionId: entry.sessionId };
  }

  /** The kind a bearer token has, if any; used to answer 403 rather than 401. */
  kindOf(bearer: string | null | undefined): TokenKind | null {
    if (!bearer) return null;
    return this.#entries.get(hash(bearer))?.kind ?? null;
  }

  revoke(bearer: string): void {
    this.#entries.delete(hash(bearer));
  }

  /** Revoke every session and relay token issued for a Harness session. */
  revokeSession(sessionId: string): void {
    for (const [h, e] of this.#entries) if (e.sessionId === sessionId) this.#entries.delete(h);
  }

  revokeAll(kind: TokenKind): void {
    for (const [h, e] of this.#entries) if (e.kind === kind) this.#entries.delete(h);
  }
}

/** The token from an `Authorization: Bearer …` header. */
export function bearerOf(req: Request): string | null {
  const h = req.headers.get("authorization");
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h) : null;
  return m?.[1] ?? null;
}
