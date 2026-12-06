#!/usr/bin/env bun
// Build the folder the Desktop App runs the Daemon from (EPU_CHAIN_ASSETS_DIR): the Daemon and the
// MCP shim bundled for Bun, the web UI build, the shipped Chain Profiles, the agent instructions
// and the license of the Bun the app ships. Run as a script, it also places that Bun's binary
// (desktop-bun.ts).
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { placeBun } from "./desktop-bun.ts";

const ROOT = resolve(import.meta.dir, "..");
export const DEFAULT_OUT = join(ROOT, "apps/desktop/src-tauri/resources/app");
/** Written into every bundle, so a later run only ever replaces a folder it made itself. */
export const MARKER = ".epu-chain-assets";

export interface BundleOptions {
  /** Use this web build instead of running the Vite build (tests). */
  webDist?: string;
}

async function bundle(entry: string, outDir: string, name: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(ROOT, entry)],
    target: "bun",
    outdir: outDir,
    naming: name,
  });
  if (!result.success) {
    throw new Error(`could not bundle ${entry}:\n${result.logs.map(String).join("\n")}`);
  }
  if (result.outputs.length !== 1) throw new Error(`${entry} bundled into more than one file`);
}

export async function bundleAssets(outDir: string, opts: BundleOptions = {}): Promise<void> {
  if (!isAbsolute(outDir)) throw new Error("the output folder must be an absolute path");
  if (existsSync(outDir)) {
    const entries = await readdir(outDir);
    if (entries.length > 0 && !entries.includes(MARKER))
      throw new Error(`${outDir} is not empty and was not made by this script; not replacing it`);
    await rm(outDir, { recursive: true, force: true });
  }
  await mkdir(outDir, { recursive: true });

  let webDist = opts.webDist;
  if (!webDist) {
    const build = Bun.spawn(["bun", "run", "build"], {
      cwd: join(ROOT, "apps/web"),
      stdout: "inherit",
      stderr: "inherit",
    });
    if ((await build.exited) !== 0) throw new Error("the web UI build failed");
    webDist = join(ROOT, "apps/web/dist");
  }
  if (!existsSync(join(webDist, "index.html")))
    throw new Error(`${webDist} has no index.html; build the web UI first`);
  await cp(webDist, join(outDir, "web"), { recursive: true });

  await bundle("apps/daemon/src/main.ts", outDir, "daemon.js");
  await bundle("apps/shim/src/main.ts", outDir, "shim.js");

  await mkdir(join(outDir, "chains"));
  for (const f of (await readdir(join(ROOT, "chains"))).filter((f) => f.endsWith(".json")))
    await cp(join(ROOT, "chains", f), join(outDir, "chains", f));
  await writeFile(
    join(outDir, "instructions.md"),
    await readFile(join(ROOT, "apps/daemon/src/harness/instructions.md")),
  );
  await mkdir(join(outDir, "licenses"));
  await cp(join(ROOT, "apps/desktop/licenses/bun.md"), join(outDir, "licenses", "bun.md"));
  await writeFile(join(outDir, MARKER), "epu-chain-agent desktop assets\n");
}

if (import.meta.main) {
  const out = process.argv[2] ? resolve(process.argv[2]) : DEFAULT_OUT;
  try {
    await bundleAssets(out);
    console.log(`desktop assets written to ${out}`);
    console.log(`Bun for the desktop app written to ${await placeBun()}`);
  } catch (e) {
    console.error(`desktop-bundle: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
