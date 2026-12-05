#!/usr/bin/env bun
/**
 * Demo fork: start a local Ethereum mainnet fork in Anvil and point the running app at it, with a
 * funded fork-only wallet. Run it in its own terminal while the app runs; the fork lasts until
 * Ctrl-C.
 *
 *   EPU_FORK_RPC_URL=<mainnet RPC URL> bun scripts/demo-fork.ts [--eth N] [--port N] [--block N]
 *
 * The mainnet RPC URL often carries an API key, so it never goes on a command line: Anvil forks
 * from a loopback relay in this process, which forwards to the URL read from the environment.
 * Passwords are read only from a no-echo terminal prompt, and nothing secret is printed.
 */
import { daemonUrl } from "../apps/cli/src/index.ts";
import { readPassword } from "../apps/cli/src/prompt.ts";

export interface DemoOptions {
  eth: number;
  port: number;
  block?: number;
}

export function parseDemoArgs(argv: readonly string[]): DemoOptions | { error: string } {
  const opts: DemoOptions = { eth: 10, port: 8546 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] as string;
    const value = argv[i + 1];
    const n = Number(value);
    if (flag === "--help" || flag === "-h") return { error: "help" };
    if (!["--eth", "--port", "--block"].includes(flag)) return { error: `unknown option ${flag}` };
    if (!value || !Number.isFinite(n) || n <= 0)
      return { error: `${flag} takes a positive number` };
    i++;
    if (flag === "--eth") {
      if (n > 1_000_000) return { error: "--eth takes at most 1000000" };
      opts.eth = n;
    } else if (!Number.isInteger(n)) {
      return { error: `${flag} takes a whole number` };
    } else if (flag === "--port") {
      if (n > 65_535) return { error: "--port takes a port number" };
      opts.port = n;
    } else {
      opts.block = n;
    }
  }
  return opts;
}

/** A loopback JSON-RPC relay to the upstream, so its URL stays out of Anvil's arguments. */
export function upstreamRelay(upstream: string): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response("not found", { status: 404 });
      try {
        const res = await fetch(upstream, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: await req.arrayBuffer(),
        });
        return new Response(res.body, {
          status: res.status,
          headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
        });
      } catch {
        // The upstream URL is never echoed back.
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32603, message: "upstream unreachable" } },
          { status: 502 },
        );
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

export async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message ?? "failed"}`);
  return body.result;
}

/** Start Anvil forking the upstream (through the relay) and wait until it answers. */
export async function startFork(
  upstream: string,
  opts: Pick<DemoOptions, "port" | "block">,
  anvil = Bun.which("anvil"),
): Promise<{ url: string; pid: number; stop: () => Promise<void> }> {
  if (!anvil) throw new Error("anvil is not installed; install Foundry first");
  const relay = upstreamRelay(upstream);
  const url = `http://127.0.0.1:${opts.port}`;
  const args = ["--host", "127.0.0.1", "--port", String(opts.port), "--silent"];
  args.push("--fork-url", relay.url);
  if (opts.block) args.push("--fork-block-number", String(opts.block));
  const proc = Bun.spawn([anvil, ...args], { stdout: "ignore", stderr: "pipe", stdin: "ignore" });
  const stop = async () => {
    proc.kill();
    await proc.exited;
    relay.stop();
  };
  for (let i = 0; i < 300; i++) {
    if (proc.exitCode !== null) break;
    const id = await rpc(url, "eth_chainId", []).catch(() => null);
    if (id === "0x1") return { url, pid: proc.pid, stop };
    if (id) {
      await stop();
      throw new Error(`the fork reports chain ${id}, not Ethereum mainnet`);
    }
    await Bun.sleep(100);
  }
  const err = (await new Response(proc.stderr).text().catch(() => "")).trim().split("\n").at(-1);
  await stop();
  throw new Error(`anvil did not start on port ${opts.port}${err ? `: ${err}` : ""}`);
}

export interface DemoIo {
  out: (s: string) => void;
  readPassword: (prompt: string) => Promise<string>;
  confirm: (question: string) => Promise<boolean>;
  fetch: typeof fetch;
}

interface Keystore {
  name: string;
  address: string;
  forkOnly: boolean;
  active: boolean;
}

/** Owner API calls. Error messages come from the app and never contain Secrets. */
function client(io: DemoIo, base: string) {
  let token: string | undefined;
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await io.fetch(`${base}${path}`, {
      method,
      headers: {
        "x-epu-source": "cli",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => null)) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(data?.error?.message ?? `${path} failed with HTTP ${res.status}`);
    return data;
  };
  return {
    call,
    async login(password: string) {
      token = (await call<{ ownerToken: string }>("POST", "/api/owner/login", { password }))
        .ownerToken;
    },
  };
}

const DEMO_KEYSTORE = "demo-fork";

/**
 * Point the app at the fork: a fork-only keystore active (created if needed), the fork's RPC
 * stored, the Trading API key offered if missing, the account funded, and the fork profile
 * activated. Returns the funded address.
 */
export async function prepareDemo(
  io: DemoIo,
  base: string,
  forkUrl: string,
  opts: Pick<DemoOptions, "eth">,
): Promise<{ address: string; keystore: string }> {
  const api = client(io, base);
  const status = await api.call<{ needsSetup?: boolean }>("GET", "/api/status");
  let password: string;
  if (status.needsSetup) {
    io.out("The app has no wallet yet. Creating a fork-only keystore for the demo.\n");
    password = await io.readPassword("New wallet password: ");
    if (!password) throw new Error("no password entered");
    if ((await io.readPassword("Repeat the password: ")) !== password)
      throw new Error("the passwords do not match");
    await api.call("POST", "/api/setup/keystore", {
      mode: "create",
      name: DEMO_KEYSTORE,
      password,
      forkOnly: true,
    });
  } else {
    password = await io.readPassword("Wallet password: ");
    if (!password) throw new Error("no password entered");
  }
  await api.login(password);

  const { keystores } = await api.call<{ keystores: Keystore[] }>("GET", "/api/owner/keystores");
  let active = keystores.find((k) => k.active);
  if (!active?.forkOnly) {
    let target = keystores.find((k) => k.forkOnly);
    const ok = await io.confirm(
      target
        ? `The active keystore is not fork-only. Switch to the fork-only keystore "${target.name}"? You can switch back in Settings → Keystores. [y/N] `
        : `The active keystore is not fork-only. Create a fork-only keystore "${DEMO_KEYSTORE}" and switch to it? You can switch back in Settings → Keystores. [y/N] `,
    );
    if (!ok) throw new Error("a fork-only keystore must be active to sign on the fork");
    let newPassword = password;
    if (target) {
      newPassword = await io.readPassword(`Password for "${target.name}": `);
    } else {
      // Same password as the current wallet, so one password serves the demo.
      target = await api.call<Keystore>("POST", "/api/owner/keystores", {
        mode: "create",
        name: DEMO_KEYSTORE,
        password,
        forkOnly: true,
      });
    }
    await api.call("POST", "/api/owner/keystores/active", {
      name: target.name,
      currentPassword: password,
      newPassword,
    });
    active = { ...target, active: true };
  }

  await api.call("PUT", "/api/owner/secrets/rpc.mainnet-fork", { value: forkUrl });
  const key = await api.call<{ set: boolean }>("GET", "/api/owner/secrets/uniswap.tradingApiKey");
  if (!key.set) {
    const value = await io.readPassword(
      "Uniswap Trading API key, for quotes and swaps (hidden; Enter to skip): ",
    );
    if (value) await api.call("PUT", "/api/owner/secrets/uniswap.tradingApiKey", { value });
    else io.out("Skipped. Add it later in Settings → Secrets before asking for quotes.\n");
  }

  const wei = BigInt(Math.round(opts.eth * 1e6)) * 10n ** 12n;
  await rpc(forkUrl, "anvil_setBalance", [active.address, `0x${wei.toString(16)}`]);
  await api.call("PUT", "/api/owner/chains/active", { id: "mainnet-fork" });
  return { address: active.address, keystore: active.name };
}

const USAGE = `Usage: EPU_FORK_RPC_URL=<mainnet RPC URL> bun scripts/demo-fork.ts [--eth N] [--port N] [--block N]

Starts a local mainnet fork in Anvil and points the running app at it with a funded,
fork-only wallet. Start the app first (bun run epu-chain daemon). Press Ctrl-C to stop the fork.

  --eth N     ETH to give the demo account (default 10)
  --port N    Anvil's port (default 8546)
  --block N   Fork at this block instead of the latest`;

async function terminalConfirm(question: string): Promise<boolean> {
  process.stderr.write(question);
  for await (const line of console) return /^y(es)?$/i.test(line.trim());
  return false;
}

export async function main(argv: readonly string[]): Promise<number> {
  const opts = parseDemoArgs(argv);
  if ("error" in opts) {
    if (opts.error !== "help") console.error(`demo-fork: ${opts.error}\n`);
    console.error(USAGE);
    return opts.error === "help" ? 0 : 2;
  }
  const upstream = process.env.EPU_FORK_RPC_URL;
  if (!upstream) {
    console.error(`demo-fork: set EPU_FORK_RPC_URL to an Ethereum mainnet RPC URL\n\n${USAGE}`);
    return 2;
  }
  if (!process.stdin.isTTY) {
    console.error("demo-fork: run this in an interactive terminal; it asks for the password");
    return 2;
  }
  let base: string;
  try {
    base = daemonUrl(process.env);
    await fetch(`${base}/api/status`);
  } catch {
    console.error("demo-fork: the app is not running; start it with: bun run epu-chain daemon");
    return 1;
  }
  let fork: Awaited<ReturnType<typeof startFork>> | undefined;
  try {
    process.stdout.write(`Starting the mainnet fork on port ${opts.port}…\n`);
    fork = await startFork(upstream, opts);
    const block = BigInt((await rpc(fork.url, "eth_blockNumber", [])) as string);
    process.stdout.write(`Forked Ethereum mainnet at block ${block}.\n`);
    const { address, keystore } = await prepareDemo(
      {
        out: (s) => process.stdout.write(s),
        readPassword,
        confirm: terminalConfirm,
        fetch,
      },
      base,
      fork.url,
      opts,
    );
    process.stdout.write(`
Ready. The app now uses "Ethereum (local fork)".
  Wallet:  ${address} (keystore "${keystore}", fork-only), funded with ${opts.eth} ETH
  App:     ${base}

Next:
  1. Open ${base} and sign in.
  2. Start a conversation with any available connection.
  3. Try: "What's in my wallet?", "Quote 0.5 ETH to USDC", "Chart my allocation",
     "Swap 0.5 ETH for USDC" and approve the card.

The fork runs until you press Ctrl-C. Its state is lost when it stops.
`);
  } catch (e) {
    console.error(`demo-fork: ${e instanceof Error ? e.message : String(e)}`);
    await fork?.stop();
    return 1;
  }
  const running = fork;
  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await running.stop();
  process.stdout.write("\nFork stopped.\n");
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
