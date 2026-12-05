#!/usr/bin/env bun
// Put the Bun that runs the Desktop App's Daemon where Tauri bundles it as a sidecar: an official
// Bun release, pinned by version and by the checksum Bun publishes for it.
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
export const BUN_VERSION = "1.4.4";
/** Tauri's `externalBin` folder. Each sidecar file name ends in its Rust target triple. */
export const SIDECAR_DIR = join(ROOT, "apps/desktop/src-tauri/binaries");
/** Installed next to the app's own binary, so a name of its own: never a second `bun`. */
export const SIDECAR_NAME = "epu-chain-bun";

export interface BunRelease {
  /** The release archive's name without `.zip`; it holds `<asset>/bun`. */
  asset: string;
  /** SHA-256 of the archive, from the release's SHASUMS256.txt. */
  sha256: string;
}

/** Bun's release archives, by Rust target triple. */
export const BUN_RELEASES: Record<string, BunRelease> = {
  // The baseline build also runs on x64 CPUs without AVX2.
  "x86_64-unknown-linux-gnu": {
    asset: "bun-linux-x64-baseline",
    sha256: "e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76",
  },
  "aarch64-unknown-linux-gnu": {
    asset: "bun-linux-aarch64",
    sha256: "baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e",
  },
};

export interface PlaceOptions {
  /** The Rust target triple; defaults to Tauri's target, else rustc's host. */
  triple?: string;
  /** Defaults to SIDECAR_DIR. */
  dir?: string;
  /** Fetch an archive's bytes; defaults to an HTTPS download. */
  download?: (url: string) => Promise<Uint8Array>;
  /** Use this archive instead of the pinned one (tests). */
  release?: BunRelease;
}

export function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Tauri sets the target triple for its build commands; otherwise this is a native build. */
export async function targetTriple(env = process.env): Promise<string> {
  if (env.TAURI_ENV_TARGET_TRIPLE) return env.TAURI_ENV_TARGET_TRIPLE;
  const rustc = Bun.spawn(["rustc", "-vV"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(rustc.stdout).text();
  const host = /^host: (\S+)$/m.exec(out)?.[1];
  if ((await rustc.exited) !== 0 || !host)
    throw new Error("could not read the Rust target from `rustc -vV`; install Rust first");
  return host;
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`downloading ${url} failed: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The CPU a triple runs on, in `process.arch` terms. */
function archOf(triple: string): string {
  return triple.startsWith("x86_64-") ? "x64" : triple.startsWith("aarch64-") ? "arm64" : triple;
}

/**
 * Write `<dir>/epu-chain-bun-<triple>` from the pinned release. The archive is kept in
 * `<dir>/.cache` and checked against its pinned checksum on every run; one that does not match
 * is never unpacked.
 */
export async function placeBun(opts: PlaceOptions = {}): Promise<string> {
  const triple = opts.triple ?? (await targetTriple());
  const release = opts.release ?? BUN_RELEASES[triple];
  if (!release) throw new Error(`no pinned Bun build for ${triple}`);
  const dir = opts.dir ?? SIDECAR_DIR;
  const cache = join(dir, ".cache", `${release.asset}-${BUN_VERSION}.zip`);

  const cached: Uint8Array | null = existsSync(cache) ? await readFile(cache) : null;
  if (!cached || sha256(cached) !== release.sha256) {
    const url = `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${release.asset}.zip`;
    const archive = await (opts.download ?? fetchBytes)(url);
    const got = sha256(archive);
    if (got !== release.sha256)
      throw new Error(`${url} has SHA-256 ${got}, not the pinned ${release.sha256}`);
    await mkdir(join(dir, ".cache"), { recursive: true });
    await writeFile(cache, archive);
  }

  const unzip = Bun.which("unzip");
  if (!unzip) throw new Error("unzip is needed to unpack Bun; install it first");
  const out = join(dir, `${SIDECAR_NAME}-${triple}`);
  const tmp = `${out}.tmp`;
  await rm(tmp, { force: true });
  const unpack = Bun.spawn([unzip, "-p", cache, `${release.asset}/bun`], {
    stdout: Bun.file(tmp),
    stderr: "pipe",
  });
  if ((await unpack.exited) !== 0) {
    await rm(tmp, { force: true });
    throw new Error(
      `unpacking ${release.asset}/bun failed: ${await new Response(unpack.stderr).text()}`,
    );
  }
  await chmod(tmp, 0o755);

  // A build for this computer's CPU must run and be the pinned version.
  if (archOf(triple) === process.arch) {
    const run = Bun.spawn([tmp, "--version"], { stdout: "pipe", stderr: "ignore", env: {} });
    const version = (await new Response(run.stdout).text()).trim();
    if ((await run.exited) !== 0 || version !== BUN_VERSION) {
      await rm(tmp, { force: true });
      throw new Error(`the unpacked Bun reports "${version}", not ${BUN_VERSION}`);
    }
  }
  await rename(tmp, out);
  return out;
}

if (import.meta.main) {
  try {
    console.log(`Bun ${BUN_VERSION} for the desktop app written to ${await placeBun()}`);
  } catch (e) {
    console.error(`desktop-bun: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
