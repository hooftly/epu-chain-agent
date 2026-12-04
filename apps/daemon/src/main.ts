import { actionRoutes } from "./actions/routes.ts";
import { sweepExpired } from "./actions/runner.ts";
import { App } from "./app.ts";
import { loadConfig } from "./config.ts";
import { mcpRoutes } from "./mcp/server.ts";
import { ownerRoutes } from "./owner/routes.ts";
import { relayRoutes } from "./relay/relay.ts";
import { createHandler } from "./server.ts";

const config = loadConfig();
const app = await App.create(config);
const handler = createHandler({
  port: config.port,
  uiOrigins: config.uiOrigins,
  routes: [...ownerRoutes(app), ...actionRoutes(app), ...mcpRoutes(app), ...relayRoutes(app)],
  tokens: app.tokens,
  secrets: () => app.wallet.secretValues(),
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

const sweeper = setInterval(() => sweepExpired(app), 10_000);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    clearInterval(sweeper);
    app.wallet.seal();
    server.stop();
    app.store.close();
    process.exit(0);
  });
}
