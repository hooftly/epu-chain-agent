// The daemon for the Playwright smoke test: a mainnet fork in anvil, a funded fork-only wallet,
// the built UI, scripted Harnesses, and a stub model server for the app to find. Needs
// ETH_MAINNET and anvil. A fork swaps through the direct route, so no Trading API key is set.
import { join } from "node:path";
import { PASSWORD, startDaemon } from "../../daemon/test/helpers.ts";
import { scriptedHarness } from "./scripted-harness.ts";

const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");
if (!upstream || !anvil) {
  console.error("the smoke test needs ETH_MAINNET and anvil");
  process.exit(1);
}
const port = Number(process.env.EPU_E2E_PORT ?? 4987);
const forkPort = port + 1;
const forkUrl = `http://127.0.0.1:${forkPort}`;

const fork = Bun.spawn([anvil, "--port", String(forkPort), "--silent", "--fork-url", upstream], {
  stdout: "ignore",
  stderr: "ignore",
});
const rpc = (method: string, params: unknown[]) =>
  fetch(forkUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
for (let i = 0; i < 300; i++) {
  if ((await rpc("eth_chainId", []).catch(() => null))?.ok) break;
  await Bun.sleep(100);
}

// A model server that only lists its models; the scripted OMP never calls it.
const models = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) =>
    new URL(req.url).pathname === "/v1/models"
      ? Response.json({ object: "list", data: [{ id: "stub-model" }] })
      : new Response("not found", { status: 404 }),
});

const h = await startDaemon({
  serve: true,
  port,
  staticDir: join(import.meta.dir, "../dist"),
  adapters: [scriptedHarness(), scriptedHarness("omp")],
  localServers: [{ name: "Stub server", port: models.port as number }],
});
const { address } = await h.app.wallet.setup({
  mode: "create",
  name: "fork",
  password: PASSWORD,
  forkOnly: true,
});
await h.app.wallet.login(PASSWORD);
await h.app.wallet.vault().set("rpc.mainnet-fork", forkUrl);
await h.app.wallet.vault().set("rpc.mainnet", upstream);
await h.app.activate("mainnet-fork", "ui");
await rpc("anvil_setBalance", [address, "0x8AC7230489E80000"]); // 10 ETH
// The browser signs in itself.
h.app.wallet.seal();
console.log(`smoke daemon ready at ${h.url}`);

const stop = async () => {
  await h.cleanup();
  models.stop(true);
  fork.kill();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
