import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_CHAINS_DIR } from "@epu-chain/chain";
import { actionRoutes } from "../src/actions/routes.ts";
import { App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import type { Route } from "../src/http.ts";
import { ownerRoutes, pendingRoutes } from "../src/owner/routes.ts";
import { createHandler } from "../src/server.ts";

export const PORT = 4870;
export const PASSWORD = "owner password";

export interface Harness {
  app: App;
  routes: Route[];
  logs: Record<string, unknown>[];
  call: (
    method: string,
    path: string,
    opts?: { token?: string; body?: unknown; headers?: Record<string, string> },
  ) => Promise<Response>;
  cleanup: () => Promise<void>;
}

/** A daemon with temp storage and cheap scrypt, called in-process. */
export async function startDaemon(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "epu-chain-daemon-"));
  const config: Config = {
    host: "127.0.0.1",
    port: PORT,
    uiOrigins: [`http://127.0.0.1:${PORT}`],
    dataDir: join(dir, "data"),
    runtimeDir: join(dir, "run"),
    keystoreDir: join(dir, "keystores"),
    chainDirs: [REPO_CHAINS_DIR],
    scryptN: 1 << 10,
  };
  const app = await App.create(config);
  const routes = [...ownerRoutes(app), ...actionRoutes(app), ...pendingRoutes()];
  const logs: Record<string, unknown>[] = [];
  const handler = createHandler({
    port: PORT,
    uiOrigins: config.uiOrigins,
    routes,
    tokens: app.tokens,
    secrets: () => app.wallet.secretValues(),
    log: (l) => logs.push(l),
  });
  return {
    app,
    routes,
    logs,
    call: (method, path, opts = {}) =>
      handler(
        new Request(`http://127.0.0.1:${PORT}${path}`, {
          method,
          headers: {
            host: `127.0.0.1:${PORT}`,
            "content-type": "application/json",
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
            ...opts.headers,
          },
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        }),
      ),
    cleanup: async () => {
      app.wallet.seal();
      app.store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
