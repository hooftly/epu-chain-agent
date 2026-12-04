import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PendingAction } from "@epu-chain/shared";
import { TRADING_API_BASE } from "@epu-chain/uniswap";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { rpc, startFork, upstreamRelay } from "../../../scripts/demo-fork.ts";
import { approve, submitPrepared } from "../src/actions/runner.ts";
import { claudeCodeAdapter } from "../src/harness/claude-code.ts";
import { codexAdapter } from "../src/harness/codex.ts";
import { ompAdapter } from "../src/harness/omp.ts";
import { TOOLS } from "../src/mcp/tools.ts";
import { type Harness, startDaemon } from "./helpers.ts";

/**
 * Property 1: no Secret egress. A canary value is planted for every kind of Secret, the
 * keystore password and the private key. Then every path that could carry one out is run:
 * owner routes, every tool, prepare and approve error paths, both relays, and a launch of every
 * Harness (fake binaries that record what they were given and call the relay). Finally every
 * response, log line, launch, session file and file on disk is scanned for any canary.
 *
 * The upstreams are local stubs that echo the credential they receive in their error messages,
 * the worst case for a provider's error text.
 */
const CANARY = {
  password: "CNRY-password-u8Hd2",
  rpc: "CNRYrpcKey7Q2mainnet",
  trading: "CNRYtradingKey9XwApi",
  anthropic: "sk-ant-CNRYanthropic4Lp",
  openai: "CNRYopenaiKey3VbLocal",
};
const PRIVATE_KEY = `0x${"c4a7".repeat(16)}` as const;
/** The fork run's own canaries: its RPC URL key, keystore password and private key. */
const FORK_CANARY = { rpc: "CNRYforkRpcKey5Tz", password: "CNRY-forkpass-2Wq" };
const FORK_KEY = `0x${"5d3b".repeat(16)}` as const;
/** Every string that must never appear. Private keys are checked without their 0x prefix. */
const NEEDLES = [
  ...Object.values(CANARY),
  ...Object.values(FORK_CANARY),
  PRIVATE_KEY.slice(2),
  PRIVATE_KEY.slice(2, 24),
  FORK_KEY.slice(2),
  FORK_KEY.slice(2, 24),
];

/** Everything observed during the run: responses, error text, log lines, fake Harness dumps. */
const seen: { where: string; text: string }[] = [];
const note = (where: string, value: unknown) =>
  seen.push({
    where,
    text:
      typeof value === "string"
        ? value
        : JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
  });

/**
 * Note everything the daemon kept (request logs, activity, every file under its folders) and
 * return each canary found anywhere observed so far, with where it was found.
 */
async function leaks(h: Harness, printed: string[]): Promise<string[]> {
  note("handler logs", h.logs);
  note("printed", printed.join(""));
  note("activity", h.app.store.listActivity({ limit: 1000 }));
  for (const root of [h.app.config.dataDir, h.app.config.runtimeDir, h.app.config.keystoreDir])
    for (const f of await walkFiles(root)) note(`file ${f}`, await readFile(f, "latin1"));
  // Set EPU_CANARY_DUMP to a file path to keep what was observed, for debugging.
  if (process.env.EPU_CANARY_DUMP)
    await writeFile(process.env.EPU_CANARY_DUMP, JSON.stringify(seen, null, 1));
  return seen.flatMap(({ where, text }) =>
    NEEDLES.filter((n) => text.toLowerCase().includes(n.toLowerCase())).map(
      (n) => `${n} in ${where}`,
    ),
  );
}

/** Capture everything written to stdout and stderr until the returned function is called. */
function capturePrinted(printed: string[]): () => void {
  const real = { out: process.stdout.write, err: process.stderr.write };
  const wrap =
    (stream: NodeJS.WriteStream, write: typeof process.stdout.write) =>
    (s: string | Uint8Array, ...rest: unknown[]) => {
      printed.push(String(s));
      return (write as (...a: unknown[]) => boolean).call(stream, s, ...rest);
    };
  process.stdout.write = wrap(process.stdout, real.out) as typeof process.stdout.write;
  process.stderr.write = wrap(process.stderr, real.err) as typeof process.stderr.write;
  return () => {
    process.stdout.write = real.out;
    process.stderr.write = real.err;
  };
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(p)));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

describe("Property 1: no Secret egress", () => {
  let h: Harness;
  let dir: string;
  let dumps: string;
  let owner: string;
  let rpcStub: ReturnType<typeof Bun.serve>;
  let modelStub: ReturnType<typeof Bun.serve>;
  const realFetch = globalThis.fetch;
  const printed: string[] = [];
  let restorePrinted: () => void = () => undefined;

  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${h.url}${path}`, {
      method,
      headers: {
        ...(owner ? { authorization: `Bearer ${owner}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    note(`${method} ${path} → ${res.status}`, text);
    return { status: res.status, text };
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "epu-chain-canary-"));
    dumps = join(dir, "dumps");
    await mkdir(dumps);

    // An RPC that knows its chain but fails every other call, echoing the key from its URL.
    rpcStub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = JSON.parse(await req.text()) as
          | { id: number; method: string }[]
          | { id: number; method: string };
        const calls = Array.isArray(body) ? body : [body];
        if (calls.every((c) => c.method === "eth_chainId")) {
          const results = calls.map((c) => ({ jsonrpc: "2.0", id: c.id, result: "0x1" }));
          return Response.json(Array.isArray(body) ? results : results[0]);
        }
        return new Response(`invalid request for key ${new URL(req.url).pathname}`, {
          status: 500,
        });
      },
    });
    // Model upstreams that echo the credential they were sent.
    modelStub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const key = req.headers.get("x-api-key") ?? req.headers.get("authorization") ?? "none";
        if (new URL(req.url).pathname.endsWith("/models"))
          return Response.json({ data: [{ id: "local-model" }] });
        return Response.json(
          { error: { message: `Incorrect API key provided: ${key}` } },
          { status: 401 },
        );
      },
    });
    // The Trading API, answered locally with an error that echoes the key.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(TRADING_API_BASE)) {
        const key = new Headers(init?.headers).get("x-api-key");
        return Response.json(
          { errorCode: "Unauthorized", detail: `Invalid API key ${key}` },
          { status: 401 },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;
    // Anything printed to the console during the run is scanned too.
    restorePrinted = capturePrinted(printed);

    const fake = join(dir, "fake-harness");
    const fakeHome = join(dir, "user-home");
    await mkdir(fakeHome);
    h = await startDaemon({
      serve: true,
      anthropicBase: `http://127.0.0.1:${modelStub.port}/v1`,
      adapters: [
        claudeCodeAdapter({ command: fake, userHome: fakeHome }),
        codexAdapter({
          command: fake,
          codexHome: join(dir, "codex-home"),
          userHome: join(dir, "codex-user-home"),
          skipCheck: true,
          tools: TOOLS.map((t) => t.name),
        }),
        ompAdapter({ command: fake, tools: TOOLS.map((t) => t.name) }),
      ],
    });
    // The fake Harness, with its settings beside it.
    await writeFile(fake, await readFile(join(import.meta.dir, "fixtures", "fake-harness.js")));
    await chmod(fake, 0o755);
    await writeFile(
      join(dir, "fake-harness.json"),
      JSON.stringify({
        dumpDir: dumps,
        roots: [dir, h.app.config.dataDir, h.app.config.runtimeDir, h.app.config.keystoreDir],
      }),
    );
    h.app.subscribe((e) => {
      if (e.type === "chat") note(`chat ${e.conversationId}`, e.event);
    });
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    restorePrinted();
    await h?.conversations.stopAll();
    await h?.cleanup();
    rpcStub?.stop(true);
    modelStub?.stop(true);
    await rm(dir, { recursive: true, force: true });
  });

  test("owner routes: setup, a wrong password, Secrets, endpoints and chains", async () => {
    await api("POST", "/api/setup/keystore", {
      mode: "import",
      name: "canary",
      password: CANARY.password,
      privateKey: PRIVATE_KEY,
    });
    expect((await api("POST", "/api/owner/login", { password: "wrong password" })).status).toBe(
      403,
    );
    const login = await api("POST", "/api/owner/login", { password: CANARY.password });
    owner = JSON.parse(login.text).ownerToken;
    const secrets: Record<string, string> = {
      "rpc.mainnet": `http://127.0.0.1:${rpcStub.port}/v2/${CANARY.rpc}`,
      "uniswap.tradingApiKey": CANARY.trading,
      "anthropic.apiKey": CANARY.anthropic,
      "openai.local.apiKey": CANARY.openai,
    };
    for (const [name, value] of Object.entries(secrets))
      expect((await api("PUT", `/api/owner/secrets/${name}`, { value })).status).toBe(200);
    await api("GET", "/api/owner/secrets");
    await api("PUT", "/api/owner/endpoints/local", {
      label: "Local",
      baseUrl: `http://127.0.0.1:${modelStub.port}/v1`,
    });
    await api("GET", "/api/owner/connections");
    expect((await api("PUT", "/api/owner/chains/active", { id: "mainnet" })).status).toBe(200);
    await api("POST", "/api/owner/unlock", { password: "wrong password" });
    await api("POST", "/api/owner/unlock", { password: CANARY.password, minutes: 5 });
    const portfolio = await api("GET", "/api/owner/portfolio");
    expect(portfolio.status).toBe(502);
    expect(portfolio.text).toContain("could not read the portfolio");
    const positions = await api("GET", "/api/owner/positions");
    expect(positions.status).toBe(502);
    expect(positions.text).toContain("could not read positions");
    await api("PUT", "/api/owner/positions/v4", { ids: ["1"] });
    await api("GET", "/api/owner/chains");
    await api("GET", "/api/owner/keystores");
  }, 60_000);

  test("every tool, through MCP, with the RPC and Trading API failing", async () => {
    const session = h.app.openSession("c-canary");
    const client = new Client({ name: "canary", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${session.sessionToken}` } },
      }),
    );
    const args: Record<string, Record<string, unknown>> = {
      get_portfolio: {},
      find_token: { query: "USDC" },
      find_pools: { tokenA: "ETH", tokenB: "USDC" },
      get_quote: { tokenIn: "ETH", tokenOut: "USDC", amount: "0.1" },
      get_price_history: { base: "ETH", quote: "USDC", window: "1d" },
      show_chart: { kind: "allocation" },
      get_pending_action: { id: "pa_missing" },
      list_activity: {},
      prepare_swap: { tokenIn: "ETH", tokenOut: "USDC", amount: "0.1" },
      prepare_open_position: {
        tokenA: "ETH",
        tokenB: "USDC",
        version: "v3",
        range: { percent: 5 },
        amountA: "0.1",
      },
      prepare_add_liquidity: { version: "v3", positionId: "1", token: "USDC", amount: "1" },
      prepare_remove_liquidity: { version: "v4", positionId: "1", percent: 50 },
      prepare_collect_fees: { version: "v3", positionId: "1" },
      pause_autopilot: { reason: "canary" },
    };
    for (const tool of TOOLS) {
      const r = await client.callTool({ name: tool.name, arguments: args[tool.name] ?? {} });
      note(`tool ${tool.name}`, r);
    }
    // An invalid call takes the validation error path.
    note("tool invalid", await client.callTool({ name: "get_quote", arguments: { amount: 1 } }));
    await client.close();
  }, 120_000);

  test("approving an action the signer refuses", async () => {
    const account = h.app.wallet.account() as `0x${string}`;
    const action: PendingAction = {
      id: "pa_canaryaaaaaa",
      sessionId: null,
      profileId: "mainnet",
      account,
      kind: "swap",
      summary: {
        side: "exactIn",
        tokenIn: "0x0000000000000000000000000000000000000000",
        tokenOut: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
        symbolIn: "ETH",
        symbolOut: "USDC",
        decimalsIn: 18,
        decimalsOut: 6,
        amountIn: 1n,
        amountOut: 1n,
        minimumOut: 1n,
        priceImpactPct: null,
        gasFeeUsd: null,
        route: null,
        source: "tradingApi",
      },
      steps: [{ to: account, from: account, data: "0x", value: 0n, chainId: 1 }],
      decoded: [],
      quote: null,
      sim: {
        ok: true,
        blockNumber: 1n,
        gasUsed: [],
        deltas: {},
        foreignApprovals: [],
        nftTransfers: [],
      },
      policy: { ok: true, violations: [] },
      status: "prepared",
      tokens: {},
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
      txHashes: [],
    };
    submitPrepared(h.app, action);
    const { done } = await approve(h.app, action.id, undefined, "ui").catch(async (e) => {
      note("approve threw", String(e));
      return { done: Promise.resolve(null) };
    });
    note("approve result", await done.catch((e) => String(e)));
    note("action after", h.app.store.getAction(action.id));
    await api("GET", `/api/owner/actions/${action.id}`);
  }, 60_000);

  test("both relays, with upstreams that echo the key", async () => {
    // A session holds one upstream, so each relay gets its own.
    const base = `http://127.0.0.1:${modelStub.port}`;
    const anthropic = h.app.openRelay(h.app.openSession("c-relay-a").sessionId, {
      kind: "anthropic",
      base,
      keyName: "anthropic.apiKey",
    });
    const openai = h.app.openRelay(h.app.openSession("c-relay-o").sessionId, {
      kind: "openai-compatible",
      base: `${base}/v1`,
      keyName: "openai.local.apiKey",
    });
    for (const [path, token] of [
      ["/relay/anthropic/v1/messages", anthropic],
      ["/relay/anthropic/v1/messages/count_tokens", anthropic],
      ["/relay/openai/v1/chat/completions", openai],
    ] as const) {
      const res = await fetch(`${h.url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      });
      note(`relay ${path} → ${res.status}`, await res.text());
    }
    const models = await fetch(`${h.url}/relay/openai/v1/models`, {
      headers: { authorization: `Bearer ${openai}` },
    });
    note("relay models", await models.text());
  });

  test("a launch of every Harness, for every kind of source", async () => {
    // The sources exactly as the connection list offers them.
    const connections = JSON.parse((await api("GET", "/api/owner/connections")).text) as {
      available: boolean;
      source: unknown;
    }[];
    const sources = connections.filter((c) => c.available).map((c) => c.source);
    expect(sources.length).toBe(4);
    for (const source of sources) {
      const res = await api("POST", "/api/owner/conversations", { source });
      expect(res.status).toBe(201);
      const { id } = JSON.parse(res.text) as { id: string };
      await api("POST", `/api/owner/conversations/${id}/messages`, { text: "hello" });
    }
    // The fakes record and exit; give the slowest a moment.
    for (let i = 0; i < 100 && (await readdir(dumps)).length < sources.length; i++)
      await Bun.sleep(100);
    for (const c of h.app.store.listConversations())
      note(`transcript ${c.id}`, h.conversations.transcript(c.id));
    const files = await readdir(dumps);
    expect(files.length).toBeGreaterThanOrEqual(sources.length);
    for (const f of files) {
      const dump = await readFile(join(dumps, f), "utf8");
      note(`launch ${f}`, dump);
      // The relay answered the fake Claude Code, without the upstream's echoed key.
      const parsed = JSON.parse(dump) as { relay: { status: number; body: string } | null };
      if (parsed.relay) expect(parsed.relay.status).toBe(401);
    }
    await h.conversations.stopAll();
  }, 60_000);

  test("no canary appears in any response, record, log, launch or file", async () => {
    expect(await leaks(h, printed)).toEqual([]);
    // The run did reach the paths it was meant to.
    const all = seen.map((s) => s.text).join("\n");
    expect(all).toContain("[redacted]");
    expect(seen.some((s) => s.where.startsWith("launch "))).toBe(true);
    expect(seen.some((s) => s.where.startsWith("relay /relay/openai"))).toBe(true);
  });
});

const upstream = process.env.ETH_MAINNET;
const tradingKey = process.env.UNISWAP_API_KEY;
const anvil = Bun.which("anvil");

describe.skipIf(!upstream || !tradingKey || !anvil)(
  "Property 1 through a real swap on a fork",
  () => {
    let h: Harness;
    let fork: Awaited<ReturnType<typeof startFork>>;
    let rpcRelay: ReturnType<typeof upstreamRelay>;
    const realFetch = globalThis.fetch;
    const printed: string[] = [];
    let restorePrinted: () => void = () => undefined;

    beforeAll(async () => {
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port as number;
      probe.stop(true);
      fork = await startFork(upstream as string, { port });
      // The fork's RPC URL carries a canary key in its path, like a hosted provider's URL.
      rpcRelay = upstreamRelay(fork.url);
      // The daemon holds a canary Trading API key; it becomes the real one only on the way out.
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith(TRADING_API_BASE)) {
          const headers = new Headers(init?.headers);
          if (headers.get("x-api-key") !== CANARY.trading)
            return Response.json({ detail: "unexpected key" }, { status: 401 });
          headers.set("x-api-key", tradingKey as string);
          return realFetch(input, { ...init, headers });
        }
        return realFetch(input, init);
      }) as typeof fetch;
      restorePrinted = capturePrinted(printed);

      h = await startDaemon({ serve: true });
      const { address } = await h.app.wallet.setup({
        mode: "import",
        name: "fork",
        password: FORK_CANARY.password,
        privateKey: FORK_KEY,
        forkOnly: true,
      });
      await h.app.wallet.login(FORK_CANARY.password);
      await h.app.wallet.vault().set("rpc.mainnet-fork", `${rpcRelay.url}/v2/${FORK_CANARY.rpc}`);
      await h.app.wallet.vault().set("uniswap.tradingApiKey", CANARY.trading);
      await h.app.activate("mainnet-fork", "ui");
      await rpc(fork.url, "anvil_setBalance", [address, "0x8AC7230489E80000"]);
    }, 120_000);

    afterAll(async () => {
      globalThis.fetch = realFetch;
      restorePrinted();
      await h?.cleanup();
      rpcRelay?.stop();
      await fork?.stop();
    });

    test("read tools, a prepared swap, approval with the password, signing and confirmation", async () => {
      const session = h.app.openSession("c-fork");
      const client = new Client({ name: "canary", version: "1.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${session.sessionToken}` } },
        }),
      );
      const call = async (name: string, args: Record<string, unknown>) => {
        const r = await client.callTool({ name, arguments: args });
        note(`fork tool ${name}`, r);
        return JSON.stringify(r);
      };
      await call("get_portfolio", {});
      await call("get_quote", { tokenIn: "ETH", tokenOut: "USDC", amount: "0.01" });
      await call("find_pools", { tokenA: "ETH", tokenB: "USDC" });
      await call("get_price_history", { base: "ETH", quote: "USDC", window: "24h" });
      await call("show_chart", { kind: "allocation" });
      const prepared = await call("prepare_swap", {
        tokenIn: "ETH",
        tokenOut: "USDC",
        amount: "0.01",
      });
      const id = /pa_[a-z2-7]{12}/.exec(prepared)?.[0];
      expect(id).toBeTruthy();
      const { done } = await approve(h.app, id as string, FORK_CANARY.password, "ui");
      const final = await done;
      note("fork action", final);
      expect(final.status).toBe("confirmed");
      await call("get_pending_action", { id });
      await call("get_portfolio", {});
      await client.close();
    }, 180_000);

    test("no canary appears anywhere after the swap", async () => {
      expect(await leaks(h, printed)).toEqual([]);
      expect(
        seen.some((s) => s.where === "fork tool get_quote" && !s.text.includes('isError":true')),
      ).toBe(true);
    });
  },
);
