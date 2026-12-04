#!/usr/bin/env bun
import { run } from "./index.ts";
import { readPassword } from "./prompt.ts";

const code = await run(process.argv.slice(2), {
  env: process.env,
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
  isTTY: process.stdin.isTTY === true,
  readPassword,
  fetch,
  runDaemon: async () => {
    // The daemon starts on import and runs until it gets SIGINT or SIGTERM.
    await import("../../daemon/src/main.ts");
    await new Promise(() => undefined);
  },
});
process.exit(code);
