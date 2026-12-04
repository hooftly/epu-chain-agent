import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Harness, PASSWORD, PORT, startDaemon } from "./helpers.ts";

const AUTH_MESSAGES = new Set([
  "a valid token is required",
  "this token is not valid for this route",
]);

let h: Harness;
const tokens: Record<string, string | undefined> = {};

beforeAll(async () => {
  h = await startDaemon();
  await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
  await h.app.wallet.login(PASSWORD);
  tokens.owner = h.app.tokens.issue("owner");
  const session = h.app.openSession("c1");
  tokens.session = session.sessionToken;
  tokens.relay = h.app.tokens.issue("relay", session.sessionId);
  tokens.bogus = "not-a-real-token";
  tokens.none = undefined;
});
afterAll(async () => {
  await h.cleanup();
});

async function isAuthFailure(res: Response): Promise<boolean> {
  if (res.status !== 401 && res.status !== 403) return false;
  const body = (await res.json()) as { error?: { message?: string } };
  return AUTH_MESSAGES.has(body.error?.message ?? "");
}

describe("Property 2: route authorization matrix", () => {
  test("each route accepts exactly its own token family", async () => {
    const rows: string[] = [];
    for (const route of h.routes) {
      const path = route.path.replace(/:name/, "rpc.mainnet").replace(/:id/, "x");
      for (const [kind, token] of Object.entries(tokens)) {
        const res = await h.call(route.method, path, {
          token,
          body: route.method === "GET" ? undefined : {},
        });
        const refused = await isAuthFailure(res);
        let allowed: boolean;
        if (route.auth === "none")
          allowed = kind === "none" || kind === "owner" || kind === "bogus";
        else allowed = kind === route.auth;
        if (refused === allowed)
          rows.push(`${route.method} ${route.path} with ${kind}: got ${res.status}`);
      }
    }
    expect(rows).toEqual([]);
  });

  test("agent tokens never reach /api/owner/*", async () => {
    for (const route of h.routes.filter((r) => r.path.startsWith("/api/owner/"))) {
      for (const kind of ["session", "relay"]) {
        const res = await h.call(route.method, route.path.replace(/:name/, "rpc.mainnet"), {
          token: tokens[kind],
          body: route.method === "GET" ? undefined : { password: PASSWORD },
        });
        expect([401, 403]).toContain(res.status);
      }
    }
  });
});

describe("Host and Origin checks", () => {
  test("a non-loopback Host is refused", async () => {
    for (const host of [
      "evil.example",
      `evil.example:${PORT}`,
      "127.0.0.1:9999",
      `192.168.1.5:${PORT}`,
    ]) {
      const res = await h.call("GET", "/api/status", { headers: { host } });
      expect(res.status).toBe(403);
    }
    expect(
      (await h.call("GET", "/api/status", { headers: { host: `localhost:${PORT}` } })).status,
    ).toBe(200);
  });

  test("a foreign Origin is refused, the UI origin and no origin are accepted", async () => {
    expect(
      (await h.call("POST", "/api/lock", { headers: { origin: "https://evil.example" } })).status,
    ).toBe(403);
    expect((await h.call("POST", "/api/lock", { headers: { origin: "null" } })).status).toBe(403);
    expect(
      (await h.call("POST", "/api/lock", { headers: { origin: `http://127.0.0.1:${PORT}` } }))
        .status,
    ).toBe(200);
    expect((await h.call("POST", "/api/lock")).status).toBe(200);
  });
});
