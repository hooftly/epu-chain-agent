import { describe, expect, test } from "bun:test";
import { bearerOf, OWNER_IDLE_MS, TokenStore } from "../src/auth/tokens.ts";

describe("TokenStore", () => {
  test("a token is accepted only for its own kind", () => {
    const store = new TokenStore();
    const kinds = ["owner", "session", "relay"] as const;
    for (const issued of kinds) {
      const token = store.issue(issued, "s1");
      for (const checked of kinds) {
        expect(store.verify(checked, token) !== null).toBe(issued === checked);
      }
    }
  });

  test("tokens are 32 random bytes, base64url", () => {
    const store = new TokenStore();
    const a = store.issue("owner");
    const b = store.issue("owner");
    expect(a).not.toBe(b);
    expect(Buffer.from(a, "base64url").length).toBe(32);
  });

  test("owner tokens expire after 12 hours idle, and use resets the clock", () => {
    let now = 0;
    const store = new TokenStore(() => now);
    const token = store.issue("owner");
    now = OWNER_IDLE_MS - 1;
    expect(store.verify("owner", token)).not.toBeNull();
    now += OWNER_IDLE_MS;
    expect(store.verify("owner", token)).not.toBeNull();
    now += OWNER_IDLE_MS + 1;
    expect(store.verify("owner", token)).toBeNull();
  });

  test("revoking a session removes its session and relay tokens only", () => {
    const store = new TokenStore();
    const session = store.issue("session", "s1");
    const relay = store.issue("relay", "s1");
    const other = store.issue("session", "s2");
    const owner = store.issue("owner");
    store.revokeSession("s1");
    expect(store.verify("session", session)).toBeNull();
    expect(store.verify("relay", relay)).toBeNull();
    expect(store.verify("session", other)?.sessionId).toBe("s2");
    expect(store.verify("owner", owner)).not.toBeNull();
  });

  test("unknown and empty tokens are refused", () => {
    const store = new TokenStore();
    expect(store.verify("owner", "nope")).toBeNull();
    expect(store.verify("owner", "")).toBeNull();
    expect(store.verify("owner", null)).toBeNull();
  });
});

describe("bearerOf", () => {
  test("reads a Bearer header only", () => {
    const req = (h?: string) =>
      new Request("http://x/", h ? { headers: { authorization: h } } : {});
    expect(bearerOf(req("Bearer abc"))).toBe("abc");
    expect(bearerOf(req("bearer abc"))).toBe("abc");
    expect(bearerOf(req("Basic abc"))).toBeNull();
    expect(bearerOf(req())).toBeNull();
  });
});
