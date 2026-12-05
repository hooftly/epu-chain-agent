import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_CHAINS_DIR } from "@epu-chain/chain";
import { actionRoutes } from "../src/actions/routes.ts";
import { App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { Conversations, type LocalServerCandidate } from "../src/harness/conversations.ts";
import { conversationRoutes } from "../src/harness/routes.ts";
import { readInstructions, shimCommand } from "../src/harness/shim.ts";
import type { HarnessAdapter } from "../src/harness/types.ts";
import type { Route } from "../src/http.ts";
import { mcpRoutes } from "../src/mcp/server.ts";
import { ownerRoutes } from "../src/owner/routes.ts";
import { relayRoutes } from "../src/relay/relay.ts";
import { createHandler } from "../src/server.ts";

export const PORT = 4870;
export const PASSWORD = "owner password";

export interface Harness {
  app: App;
  conversations: Conversations;
  routes: Route[];
  logs: Record<string, unknown>[];
  call: (
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<Response>;
  /** A fetch that reaches the in-process handler, for SDK clients. */
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Base URL; reachable over the network only when started with `serve`. */
  url: string;
  cleanup: () => Promise<void>;
}

/**
 * A daemon with temp storage and cheap scrypt, called in-process. With `serve`, it also listens
 * on a random loopback port for clients in other processes.
 */
/** A port the kernel reports free; a random pick could land on a socket already in use. */
export function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port as number;
  probe.stop(true);
  return port;
}

export async function startDaemon(
  opts: {
    serve?: boolean;
    /** With `serve`, listen on this port instead of a random one. */
    port?: number;
    /** Folder of a built UI to serve. */
    staticDir?: string;
    adapters?: HarnessAdapter[];
    anthropicBase?: string;
    /** Model servers looked for on this computer, in place of the usual ports. */
    localServers?: LocalServerCandidate[];
  } = {},
): Promise<Harness> {
  const port = opts.serve ? (opts.port ?? freePort()) : PORT;
  const dir = await mkdtemp(join(tmpdir(), "epu-chain-daemon-"));
  const config: Config = {
    host: "127.0.0.1",
    port,
    uiOrigins: [`http://127.0.0.1:${port}`],
    dataDir: join(dir, "data"),
    runtimeDir: join(dir, "run"),
    keystoreDir: join(dir, "keystores"),
    chainDirs: [REPO_CHAINS_DIR],
    scryptN: 1 << 10,
  };
  const app = await App.create(config);
  const conversations = new Conversations(app, {
    adapters: opts.adapters ?? [],
    daemonUrl: `http://127.0.0.1:${port}`,
    shim: shimCommand(config.runtimeDir),
    instructions: readInstructions,
    ...(opts.anthropicBase ? { anthropicBase: opts.anthropicBase } : {}),
    ...(opts.localServers ? { localServers: opts.localServers } : {}),
  });
  const routes = [
    ...ownerRoutes(app),
    ...actionRoutes(app),
    ...mcpRoutes(app),
    ...relayRoutes(app),
    ...conversationRoutes(app, conversations),
  ];
  const logs: Record<string, unknown>[] = [];
  const handler = createHandler({
    port,
    uiOrigins: config.uiOrigins,
    routes,
    tokens: app.tokens,
    secrets: () => app.wallet.secretValues(),
    log: (l) => logs.push(l),
    ...(opts.staticDir ? { staticDir: opts.staticDir } : {}),
  });
  const server = opts.serve
    ? Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 255, fetch: handler })
    : undefined;
  return {
    app,
    conversations,
    routes,
    logs,
    url: `http://127.0.0.1:${port}`,
    fetch: (input, init) => {
      const req =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init);
      // A real HTTP client always sends Host; an in-process Request has none.
      if (!req.headers.has("host")) req.headers.set("host", new URL(req.url).host);
      return handler(req);
    },
    call: (method, path, o = {}) =>
      handler(
        new Request(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: {
            host: `127.0.0.1:${port}`,
            "content-type": "application/json",
            ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
            ...o.headers,
          },
          body: o.body === undefined ? undefined : JSON.stringify(o.body),
        }),
      ),
    cleanup: async () => {
      await conversations.stopAll();
      server?.stop(true);
      app.wallet.seal();
      app.store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
