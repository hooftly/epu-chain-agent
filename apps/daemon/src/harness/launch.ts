import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "@epu-chain/shared";
import type { HarnessEvent } from "./types.ts";

/** The only variables a Harness inherits from the Daemon's environment (Req 3.3, 7.6). */
export const ENV_ALLOWLIST = ["PATH", "LANG", "TERM", "TMPDIR", "USER", "XDG_RUNTIME_DIR"] as const;

export function baseEnv(
  from: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) {
    const v = from[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/** A fresh, private folder for one session. Anything left from an earlier launch is removed. */
export async function freshDir(path: string): Promise<string> {
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

/** A folder kept between launches, private to the owner. */
export async function privateDir(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
  return path;
}

export async function writePrivate(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

export interface LaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** Contents of every file written for this launch. */
  files: Record<string, string>;
  /** Private folders to create first. */
  dirs?: string[];
}

/** Refuse a launch whose arguments, environment or files contain a vault value (Property 1). */
export function assertNoSecrets(spec: LaunchSpec, secrets: readonly string[]): void {
  const haystacks = [
    spec.command,
    ...spec.args,
    ...Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
    ...Object.values(spec.files),
  ];
  for (const s of secrets) {
    if (s.length < 8) continue;
    if (haystacks.some((h) => h.includes(s))) {
      throw new AppError("Forbidden", "refusing to start a Harness with a secret in its launch");
    }
  }
}

/** Write the launch's files after the secret check. */
export async function writeLaunchFiles(
  spec: LaunchSpec,
  secrets: readonly string[],
): Promise<void> {
  assertNoSecrets(spec, secrets);
  for (const dir of spec.dirs ?? []) await privateDir(dir);
  for (const [path, content] of Object.entries(spec.files)) await writePrivate(path, content);
}

export function spawnHarness(spec: LaunchSpec) {
  return Bun.spawn([spec.command, ...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Lines of a byte stream, decoded as UTF-8. */
export async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let i = buffer.indexOf("\n");
    while (i >= 0) {
      const line = buffer.slice(0, i).trim();
      buffer = buffer.slice(i + 1);
      if (line) yield line;
      i = buffer.indexOf("\n");
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield rest;
}

/** The last lines of a stream, for error messages; read in the background. */
export function tail(stream: ReadableStream<Uint8Array>, max = 20): () => string {
  const kept: string[] = [];
  (async () => {
    for await (const line of lines(stream)) {
      kept.push(line);
      if (kept.length > max) kept.shift();
    }
  })().catch(() => undefined);
  return () => kept.join("\n");
}

/** A push-based async queue for Harness events. */
export class EventQueue implements AsyncIterable<HarnessEvent> {
  #items: HarnessEvent[] = [];
  #waiting: ((r: IteratorResult<HarnessEvent>) => void)[] = [];
  #closed = false;

  push(e: HarnessEvent): void {
    if (this.#closed) return;
    const w = this.#waiting.shift();
    if (w) w({ value: e, done: false });
    else this.#items.push(e);
  }

  close(): void {
    this.#closed = true;
    for (const w of this.#waiting.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<HarnessEvent> {
    return {
      next: () => {
        const item = this.#items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiting.push(resolve));
      },
    };
  }
}

/** Run a command and return its stdout, or null if it fails or takes too long. */
export async function probe(
  command: string[],
  env: Record<string, string>,
  timeoutMs = 15_000,
): Promise<string | null> {
  try {
    const proc = Bun.spawn(command, { env, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const out = await new Response(proc.stdout).text();
    clearTimeout(timer);
    return (await proc.exited) === 0 ? out : null;
  } catch {
    return null;
  }
}

/** Compare dotted versions numerically. */
export function versionAtLeast(version: string, minimum: string): boolean {
  const a = version.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const b = minimum.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

export const sessionPaths = (runtimeDir: string, sessionId: string) =>
  join(runtimeDir, "sessions", sessionId);
