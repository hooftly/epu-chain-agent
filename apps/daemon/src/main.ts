import { App } from "./app.ts";
import { loadConfig } from "./config.ts";
import { ownerRoutes, pendingRoutes } from "./owner/routes.ts";
import { createHandler } from "./server.ts";

const config = loadConfig();
const app = await App.create(config);
const handler = createHandler({
  port: config.port,
  uiOrigins: config.uiOrigins,
  routes: [...ownerRoutes(app), ...pendingRoutes()],
  tokens: app.tokens,
  secrets: () => app.wallet.secretValues(),
});
const server = Bun.serve({ hostname: config.host, port: config.port, fetch: handler });
console.log(
  JSON.stringify({
    t: new Date().toISOString(),
    msg: "listening",
    url: `http://${config.host}:${server.port}`,
  }),
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    app.wallet.seal();
    server.stop();
    app.store.close();
    process.exit(0);
  });
}
