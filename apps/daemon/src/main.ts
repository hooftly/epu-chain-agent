import { join } from "node:path";
import { actionRoutes } from "./actions/routes.ts";
import { sweepExpired } from "./actions/runner.ts";
import { App } from "./app.ts";
import { assetPaths } from "./assets.ts";
import { loadConfig } from "./config.ts";
import { claudeCodeAdapter } from "./harness/claude-code.ts";
import { codexAdapter } from "./harness/codex.ts";
import { checkCodexLockdown } from "./harness/codex-check.ts";
import { Conversations } from "./harness/conversations.ts";
import { ompAdapter } from "./harness/omp.ts";
import { conversationRoutes } from "./harness/routes.ts";
import { shimCommand } from "./harness/shim.ts";
import { mcpRoutes } from "./mcp/server.ts";
import { TOOLS } from "./mcp/tools.ts";
import { ownerRoutes } from "./owner/routes.ts";
import { relayRoutes } from "./relay/relay.ts";
import { createHandler } from "./server.ts";

const config = loadConfig();
const assets = assetPaths();
const app = await App.create(config);
const conversations = new Conversations(app, {
  adapters: [
    claudeCodeAdapter(),
    codexAdapter({
      codexHome: join(config.dataDir, "codex-home"),
      userHome: join(config.dataDir, "codex-user-home"),
      tools: TOOLS.map((t) => t.name),
      check: (_version, model) =>
        checkCodexLockdown({}, join(config.runtimeDir, "codex-check"), undefined, model),
    }),
    ompAdapter({ tools: TOOLS.map((t) => t.name) }),
  ],
  daemonUrl: `http://127.0.0.1:${config.port}`,
  shim: shimCommand(config.runtimeDir, assets.shim),
  instructions: () => Bun.file(assets.instructions).text(),
});
const handler = createHandler({
  port: config.port,
  uiOrigins: config.uiOrigins,
  routes: [
    ...ownerRoutes(app),
    ...actionRoutes(app),
    ...mcpRoutes(app),
    ...relayRoutes(app),
    ...conversationRoutes(app, conversations),
  ],
  tokens: app.tokens,
  secrets: () => app.wallet.secretValues(),
  staticDir: assets.webDir,
});
// Model streams can pause for a while; keep idle connections open up to Bun's maximum.
const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  idleTimeout: 255,
  fetch: handler,
});
console.log(
  JSON.stringify({
    t: new Date().toISOString(),
    msg: "listening",
    url: `http://${config.host}:${server.port}`,
  }),
);

// An exception thrown from a timer would end the process, so the sweep logs and carries on.
const sweeper = setInterval(() => {
  try {
    sweepExpired(app);
  } catch (e) {
    console.error(
      JSON.stringify({
        t: new Date().toISOString(),
        msg: "sweep failed",
        error: e instanceof Error ? e.name : "unknown",
      }),
    );
  }
}, 10_000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    clearInterval(sweeper);
    await conversations.stopAll().catch(() => undefined);
    app.wallet.seal();
    server.stop();
    app.store.close();
    process.exit(0);
  });
}
