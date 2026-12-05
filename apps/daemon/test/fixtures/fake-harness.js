#!/usr/bin/env bun
// A stand-in for a Harness binary, for leak tests. It answers version and sign-in probes, and
// otherwise records its arguments, environment and every file it can see in the test's own
// folders, calls the relay the way Claude Code would if it was given one, and exits. Its
// settings come from fake-harness.json beside it, since the launch environment is allowlisted.
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("99.0.0");
  process.exit(0);
}
if (args[0] === "auth" || args[0] === "login") {
  console.log('{"loggedIn":true}');
  process.exit(0);
}

const { dumpDir, roots } = JSON.parse(
  fs.readFileSync(path.join(import.meta.dir, "fake-harness.json"), "utf8"),
);
const files = {};
const walk = (p, depth = 0) => {
  try {
    if (depth > 8 || !roots.some((r) => p.startsWith(r))) return;
    const st = fs.lstatSync(p);
    if (st.isFile()) files[p] = fs.readFileSync(p, "utf8");
    else if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e), depth + 1);
  } catch {}
};
walk(process.cwd());
for (const v of [...args, ...Object.values(process.env)]) {
  if (typeof v !== "string") continue;
  for (const m of v.match(/\/[^\s"',;:=]+/g) ?? []) walk(m);
}

let relay = null;
if (process.env.ANTHROPIC_BASE_URL) {
  try {
    const res = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      },
      body: "{}",
    });
    relay = { status: res.status, body: await res.text() };
  } catch (e) {
    relay = { status: 0, body: String(e) };
  }
}
fs.writeFileSync(
  path.join(dumpDir, `${process.pid}.json`),
  JSON.stringify({ argv: process.argv, env: process.env, cwd: process.cwd(), files, relay }),
);
