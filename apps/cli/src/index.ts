import type { StatusResponse } from "@epu-chain/shared";

export const USAGE = `Usage: epu-chain <command>

Commands:
  status [--json]          Wallet state, approval mode, account, chain and pending approvals
  unlock [--minutes N]     Sign in and unlock for agent actions (asks for the password)
  lock                     Lock the wallet now
  pause                    Pause Autopilot now
  resume                   Resume Autopilot (asks for the password)
  daemon                   Run the app in the foreground
  login codex [--device-auth]
                           Sign in to Codex for the app, with Codex's own login

The password is read only from an interactive terminal prompt.
EPU_CHAIN_URL or EPU_CHAIN_PORT select the app (default http://127.0.0.1:4870).`;

export type Command =
  | { name: "status"; json: boolean }
  | { name: "unlock"; minutes?: number }
  | { name: "lock" }
  | { name: "pause" }
  | { name: "resume" }
  | { name: "daemon" }
  | { name: "login"; harness: "codex"; deviceAuth: boolean }
  | { name: "help" };

/** Parse arguments. There is deliberately no way to pass a password. */
export function parseArgs(argv: readonly string[]): Command | { error: string } {
  const [name, ...rest] = argv;
  const extra = (allowed: string[]) => rest.find((a) => !allowed.includes(a));
  switch (name) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return { name: "help" };
    case "status": {
      const bad = extra(["--json"]);
      if (bad) return { error: `unknown option for status: ${bad}` };
      return { name: "status", json: rest.includes("--json") };
    }
    case "unlock": {
      let minutes: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i] as string;
        const inline = /^--minutes=(.*)$/.exec(a);
        if (a === "--minutes" || inline) {
          const v = inline ? inline[1] : rest[++i];
          const n = Number(v);
          if (!v || !Number.isInteger(n) || n < 1 || n > 1440)
            return { error: "--minutes takes a whole number from 1 to 1440" };
          minutes = n;
        } else {
          return { error: `unknown option for unlock: ${a}` };
        }
      }
      return minutes === undefined ? { name: "unlock" } : { name: "unlock", minutes };
    }
    case "lock":
    case "pause":
    case "resume":
    case "daemon": {
      const bad = extra([]);
      if (bad) return { error: `${name} takes no options (got ${bad})` };
      return { name };
    }
    case "login": {
      const [harness, ...opts] = rest;
      if (harness !== "codex") return { error: "login takes a harness: codex" };
      const bad = opts.find((a) => a !== "--device-auth");
      if (bad) return { error: `unknown option for login codex: ${bad}` };
      return { name: "login", harness, deviceAuth: opts.includes("--device-auth") };
    }
    default:
      return { error: `unknown command: ${name}` };
  }
}

export interface Io {
  env: Record<string, string | undefined>;
  out: (s: string) => void;
  err: (s: string) => void;
  /** Whether stdin is an interactive terminal. */
  isTTY: boolean;
  /** Read a line from the terminal without echoing it. */
  readPassword: (prompt: string) => Promise<string>;
  fetch: typeof fetch;
  /** Run the daemon in this process. */
  runDaemon: () => Promise<void>;
  /** Run `codex login` against the App's own Codex home, in this terminal. Returns its exit code. */
  codexLogin: (args: string[]) => Promise<number>;
}

export class CliError extends Error {}

/** The daemon's base URL. Only loopback addresses are accepted: passwords are sent to it. */
export function daemonUrl(env: Record<string, string | undefined>): string {
  const raw = env.EPU_CHAIN_URL ?? `http://127.0.0.1:${env.EPU_CHAIN_PORT ?? 4870}`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new CliError("EPU_CHAIN_URL is not a URL");
  }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))
    throw new CliError("the app must be reached on a loopback http address");
  return u.origin;
}

export function formatStatus(s: StatusResponse & { needsSetup?: boolean }): string {
  if (s.needsSetup)
    return "Not set up yet. Open the app in a browser to create or import a wallet.";
  const wallet = { sealed: "sealed (not signed in)", locked: "locked", unlocked: "unlocked" }[
    s.wallet
  ];
  const mode =
    s.approvalMode === null
      ? "–"
      : s.approvalMode === "autopilot"
        ? `Autopilot${s.paused ? " (paused)" : ""}`
        : "Ask every time";
  const chain = s.activeProfile
    ? `${s.activeProfile.id} (chain ${s.activeProfile.chainId}${s.activeProfile.fork ? ", local fork" : ""})`
    : "none";
  return [
    `Wallet:            ${wallet}`,
    `Approval mode:     ${mode}`,
    `Account:           ${s.account ?? "–"}`,
    `Chain:             ${chain}`,
    `Pending approvals: ${s.pendingApprovals}`,
  ].join("\n");
}

async function call<T>(
  io: Io,
  base: string,
  method: string,
  path: string,
  opts: { body?: unknown; token?: string } = {},
): Promise<T> {
  let res: Response;
  try {
    res = await io.fetch(`${base}${path}`, {
      method,
      headers: {
        "x-epu-source": "cli",
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  } catch {
    throw new CliError(`the app is not running at ${base}; start it with "epu-chain daemon"`);
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const message = (data as { error?: { message?: string } } | null)?.error?.message;
    throw new CliError(message ?? `request failed with HTTP ${res.status}`);
  }
  return data as T;
}

async function password(io: Io, prompt: string): Promise<string> {
  if (!io.isTTY)
    throw new CliError(
      "this command asks for the password and needs an interactive terminal; it never reads one from arguments, the environment or a pipe",
    );
  const pw = await io.readPassword(prompt);
  if (!pw) throw new CliError("no password entered");
  return pw;
}

/** Sign in with the password and return an owner token. */
async function login(io: Io, base: string, pw: string): Promise<string> {
  const { ownerToken } = await call<{ ownerToken: string }>(io, base, "POST", "/api/owner/login", {
    body: { password: pw },
  });
  return ownerToken;
}

/** Run one command. Returns the process exit code. */
export async function run(argv: readonly string[], io: Io): Promise<number> {
  const cmd = parseArgs(argv);
  if ("error" in cmd) {
    io.err(`epu-chain: ${cmd.error}\n\n${USAGE}\n`);
    return 2;
  }
  try {
    switch (cmd.name) {
      case "help":
        io.out(`${USAGE}\n`);
        return 0;
      case "daemon":
        await io.runDaemon();
        return 0;
      case "login":
        // Codex's own sign-in flow, run by the owner; the App never sees the credentials.
        return await io.codexLogin(cmd.deviceAuth ? ["--device-auth"] : []);
      case "status": {
        const s = await call<StatusResponse & { needsSetup?: boolean }>(
          io,
          daemonUrl(io.env),
          "GET",
          "/api/status",
        );
        io.out(cmd.json ? `${JSON.stringify(s, null, 2)}\n` : `${formatStatus(s)}\n`);
        return 0;
      }
      case "lock": {
        const s = await call<StatusResponse>(io, daemonUrl(io.env), "POST", "/api/lock");
        io.out(`Locked. The wallet is ${s.wallet}.\n`);
        return 0;
      }
      case "pause": {
        await call<StatusResponse>(io, daemonUrl(io.env), "POST", "/api/pause");
        io.out("Autopilot paused. Nothing is signed without your approval until you resume.\n");
        return 0;
      }
      case "unlock": {
        const base = daemonUrl(io.env);
        const pw = await password(io, "Wallet password: ");
        const token = await login(io, base, pw);
        await call(io, base, "POST", "/api/owner/unlock", {
          token,
          body: { password: pw, ...(cmd.minutes ? { minutes: cmd.minutes } : {}) },
        });
        io.out(
          cmd.minutes
            ? `Unlocked for ${cmd.minutes} minutes.\n`
            : "Unlocked until the policy's auto-lock time, or until you lock it.\n",
        );
        return 0;
      }
      case "resume": {
        const base = daemonUrl(io.env);
        const pw = await password(io, "Wallet password: ");
        const token = await login(io, base, pw);
        await call(io, base, "POST", "/api/owner/resume", { token, body: { password: pw } });
        io.out("Autopilot resumed.\n");
        return 0;
      }
    }
  } catch (e) {
    io.err(`epu-chain: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}
