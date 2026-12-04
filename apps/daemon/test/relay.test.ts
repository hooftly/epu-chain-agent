import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { RELAY_PATHS } from "../src/relay/relay.ts";
import { type Harness, PASSWORD, startDaemon } from "./helpers.ts";

const ANTHROPIC_KEY = "sk-ant-test-relay-key-0123456789abcdef";
const OPENAI_KEY = "sk-openai-test-relay-key-0123456789";

interface Seen {
  method: string;
  path: string;
  search: string;
  headers: Record<string, string>;
  body: string;
}

describe("Property 12: model relay", () => {
  let h: Harness;
  let stub: ReturnType<typeof Bun.serve>;
  let elsewhere: ReturnType<typeof Bun.serve>;
  const seen: Seen[] = [];
  let elsewhereHits = 0;
  let lastChunkSentAt = 0;
  let base: string;

  const relay = (
    path: string,
    o: {
      token?: string;
      xApiKey?: string;
      method?: string;
      body?: string;
      headers?: Record<string, string>;
    } = {},
  ) =>
    fetch(`${h.url}${path}`, {
      method: o.method ?? "POST",
      headers: {
        "content-type": "application/json",
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.xApiKey ? { "x-api-key": o.xApiKey } : {}),
        ...o.headers,
      },
      body: o.body,
    });

  beforeAll(async () => {
    elsewhere = Bun.serve({
      port: 0,
      fetch: () => {
        elsewhereHits++;
        return new Response("elsewhere");
      },
    });
    stub = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        seen.push({
          method: req.method,
          path: url.pathname,
          search: url.search,
          headers: Object.fromEntries(req.headers),
          body: req.method === "POST" ? await req.text() : "",
        });
        if (url.pathname === "/v1/redirect-me" || url.searchParams.has("redirect")) {
          return Response.redirect(`http://127.0.0.1:${elsewhere.port}/`, 302);
        }
        if (url.pathname === "/v1/messages") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream({
            async start(controller) {
              for (let i = 0; i < 3; i++) {
                controller.enqueue(encoder.encode(`event: delta\ndata: {"i":${i}}\n\n`));
                lastChunkSentAt = Date.now();
                await Bun.sleep(150);
              }
              controller.close();
            },
          });
          return new Response(stream, {
            headers: { "content-type": "text/event-stream", "set-cookie": "a=b" },
          });
        }
        if (url.searchParams.has("echo")) {
          // A provider error that quotes the credential it was sent, in the body and a header.
          const sent = req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? "";
          return Response.json(
            { error: { message: `Incorrect API key provided: ${sent}` } },
            { status: 401, headers: { "x-echo": sent } },
          );
        }
        if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "local" }] });
        return Response.json({ ok: true, path: url.pathname });
      },
    });
    base = `http://127.0.0.1:${stub.port}/v1`;
    h = await startDaemon({ serve: true });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    await h.app.wallet.vault().set("anthropic.apiKey", ANTHROPIC_KEY);
    await h.app.wallet.vault().set("openai.remote.apiKey", OPENAI_KEY);
  });

  afterAll(async () => {
    await h.cleanup();
    stub.stop(true);
    elsewhere.stop(true);
  });

  const anthropicSession = () => {
    const { sessionId } = h.app.openSession("c-anthropic");
    const token = h.app.openRelay(sessionId, {
      kind: "anthropic",
      base,
      keyName: "anthropic.apiKey",
    });
    return { sessionId, token };
  };

  test("only the documented paths are routed", () => {
    expect(RELAY_PATHS.map((p) => `${p.method} /relay/${p.family}/v1${p.path}`)).toEqual([
      "POST /relay/anthropic/v1/messages",
      "POST /relay/anthropic/v1/messages/count_tokens",
      "POST /relay/openai/v1/chat/completions",
      "GET /relay/openai/v1/models",
    ]);
  });

  test("Anthropic: the token in x-api-key is swapped for the vault key and the stream passes through", async () => {
    const { token } = anthropicSession();
    const body = JSON.stringify({ model: "claude-x", stream: true, messages: [] });
    seen.length = 0;
    const res = await relay("/relay/anthropic/v1/messages?beta=true", {
      xApiKey: token,
      body,
      headers: {
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "some-beta",
        cookie: "session=1",
        "x-epu-source": "cli",
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    const firstAt = Date.now();
    let text = new TextDecoder().decode(first.value);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    // The first event arrived while the upstream was still streaming.
    expect(firstAt).toBeLessThan(lastChunkSentAt);
    expect(text.match(/event: delta/g)?.length).toBe(3);

    const s = seen[0] as Seen;
    expect(s.path).toBe("/v1/messages");
    expect(s.search).toBe("?beta=true");
    expect(s.body).toBe(body);
    expect(s.headers["x-api-key"]).toBe(ANTHROPIC_KEY);
    expect(s.headers.authorization).toBeUndefined();
    expect(s.headers["anthropic-version"]).toBe("2023-06-01");
    expect(s.headers["anthropic-beta"]).toBe("some-beta");
    expect(s.headers.cookie).toBeUndefined();
    expect(s.headers["x-epu-source"]).toBeUndefined();
    expect(s.headers.host).toBe(`127.0.0.1:${stub.port}`);
    expect(JSON.stringify(s.headers)).not.toContain(token);
  });

  test("Anthropic: a bearer token works too, and count_tokens is forwarded", async () => {
    const { token } = anthropicSession();
    seen.length = 0;
    const res = await relay("/relay/anthropic/v1/messages/count_tokens", { token, body: "{}" });
    expect(res.status).toBe(200);
    expect(seen[0]?.path).toBe("/v1/messages/count_tokens");
    expect(seen[0]?.headers["x-api-key"]).toBe(ANTHROPIC_KEY);
  });

  test("OpenAI-compatible: the key goes in Authorization; a keyless source sends none", async () => {
    const withKey = h.app.openSession("c-openai");
    const keyed = h.app.openRelay(withKey.sessionId, {
      kind: "openai-compatible",
      base: `${base}/`,
      keyName: "openai.remote.apiKey",
    });
    seen.length = 0;
    const res = await relay("/relay/openai/v1/chat/completions", { token: keyed, body: "{}" });
    expect(res.status).toBe(200);
    expect(seen[0]?.path).toBe("/v1/chat/completions");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);

    const keyless = h.app.openSession("c-local");
    const local = h.app.openRelay(keyless.sessionId, { kind: "openai-compatible", base });
    seen.length = 0;
    const models = await relay("/relay/openai/v1/models", { token: local, method: "GET" });
    expect(await models.json()).toEqual({ data: [{ id: "local" }] });
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  test("an upstream error that quotes the key comes back redacted", async () => {
    const { sessionId } = h.app.openSession("c-echo");
    const token = h.app.openRelay(sessionId, {
      kind: "openai-compatible",
      base,
      keyName: "openai.remote.apiKey",
    });
    const res = await relay("/relay/openai/v1/chat/completions?echo=1", { token, body: "{}" });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-echo")).toBeNull();
    const text = await res.text();
    expect(text).not.toContain(OPENAI_KEY);
    expect(text).toContain("Incorrect API key provided: Bearer [redacted]");

    const anthropic = anthropicSession();
    const a = await relay("/relay/anthropic/v1/messages/count_tokens?echo=1", {
      token: anthropic.token,
      body: "{}",
    });
    expect(a.status).toBe(401);
    expect(await a.text()).not.toContain(ANTHROPIC_KEY);
  });

  test("a token is confined to its own provider and to allowlisted paths", async () => {
    const { token } = anthropicSession();
    seen.length = 0;
    expect((await relay("/relay/openai/v1/chat/completions", { token, body: "{}" })).status).toBe(
      403,
    );
    for (const path of [
      "/relay/anthropic/v1/complete",
      "/relay/anthropic/v1/files",
      "/relay/openai/v1/embeddings",
      "/relay/anthropic/v1/messages/../../../admin",
      "/relay/other/v1/messages",
    ]) {
      expect((await relay(path, { token, body: "{}" })).status).toBe(404);
    }
    expect(seen).toEqual([]);
  });

  test("a redirect from the provider is not passed on", async () => {
    const { token } = anthropicSession();
    const res = await relay("/relay/anthropic/v1/messages?redirect=1", { token, body: "{}" });
    expect(res.status).toBe(502);
    expect(elsewhereHits).toBe(0);
  });

  test("unknown tokens get 401, and ending the session revokes the token", async () => {
    expect((await relay("/relay/anthropic/v1/messages", { body: "{}" })).status).toBe(401);
    expect(
      (await relay("/relay/anthropic/v1/messages", { xApiKey: "not-a-token", body: "{}" })).status,
    ).toBe(401);
    const { sessionId, token } = anthropicSession();
    expect(
      (await relay("/relay/anthropic/v1/messages/count_tokens", { token, body: "{}" })).status,
    ).toBe(200);
    h.app.closeSession(sessionId);
    expect(
      (await relay("/relay/anthropic/v1/messages/count_tokens", { token, body: "{}" })).status,
    ).toBe(401);
  });

  test("relay tokens reach nothing else", async () => {
    const { token } = anthropicSession();
    for (const [method, path] of [
      ["GET", "/api/owner/activity"],
      ["POST", "/mcp"],
      ["GET", "/api/status"],
    ] as const) {
      const res = await fetch(`${h.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
    }
  });

  test("an unreachable provider is a 502 without its address", async () => {
    const { sessionId } = h.app.openSession("c-down");
    const token = h.app.openRelay(sessionId, {
      kind: "openai-compatible",
      base: "http://127.0.0.1:9/v1",
    });
    const res = await relay("/relay/openai/v1/chat/completions", { token, body: "{}" });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("127.0.0.1:9");
  });

  test("logs hold method, path, session, status and duration only", () => {
    const relayed = h.logs.filter((l) => String(l.path).startsWith("/relay/"));
    expect(relayed.length).toBeGreaterThan(5);
    for (const line of relayed) {
      expect(Object.keys(line).sort()).toEqual(
        expect.arrayContaining(["method", "ms", "path", "status", "t"]),
      );
      for (const k of Object.keys(line)) {
        expect(["t", "method", "path", "session", "status", "ms"]).toContain(k);
      }
    }
    const all = JSON.stringify(h.logs);
    expect(all).not.toContain(ANTHROPIC_KEY);
    expect(all).not.toContain(OPENAI_KEY);
    expect(all).not.toContain("beta=true");
    expect(relayed.some((l) => typeof l.session === "string")).toBe(true);
  });

  test("a sealed app relays nothing", async () => {
    const { token } = anthropicSession();
    h.app.wallet.seal();
    const res = await relay("/relay/anthropic/v1/messages/count_tokens", { token, body: "{}" });
    expect(res.status).toBe(423);
    await h.app.wallet.login(PASSWORD);
  });
});
