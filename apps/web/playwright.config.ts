import { defineConfig } from "@playwright/test";

const port = Number(process.env.EPU_E2E_PORT ?? 4987);

// Local only: the server forks mainnet and quotes through the Uniswap Trading API.
export default defineConfig({
  testDir: "e2e",
  timeout: 240_000,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: process.env.EPU_E2E_CHANNEL ?? "chrome",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "bun run build && bun e2e/serve.ts",
    url: `http://127.0.0.1:${port}/api/status`,
    timeout: 120_000,
    reuseExistingServer: false,
    stdout: "pipe",
  },
});
