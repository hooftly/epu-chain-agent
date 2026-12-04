#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./index.ts";
import { readPassword } from "./prompt.ts";

const code = await run(process.argv.slice(2), {
  env: process.env,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  isTTY: process.stdin.isTTY === true,
  readPassword,
  fetch,
  codexLogin: async (args) => {
    const { loadConfig } = await import("../../daemon/src/config.ts");
    const codexHome = join(loadConfig().dataDir, "codex-home");
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    const proc = Bun.spawn(["codex", "login", ...args], {
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["inherit", "inherit", "inherit"],
    });
    return await proc.exited;
  },
  runDaemon: async () => {
    // The daemon starts on import and runs until it gets SIGINT or SIGTERM.
    await import("../../daemon/src/main.ts");
    await new Promise(() => undefined);
  },
});
process.exit(code);
