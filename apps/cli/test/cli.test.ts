import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Harness, PASSWORD, startDaemon } from "../../daemon/test/helpers.ts";
import { daemonUrl, formatStatus, type Io, parseArgs, run } from "../src/index.ts";

function io(overrides: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const value: Io = {
    env: {},
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    isTTY: true,
    readPassword: async (p) => {
      prompts.push(p);
      return PASSWORD;
    },
    fetch,
    runDaemon: async () => undefined,
    codexLogin: async () => 0,
    ...overrides,
  };
  return { io: value, out, err, prompts };
}

describe("argument parsing", () => {
  test("commands and options", () => {
    expect(parseArgs([])).toEqual({ name: "help" });
    expect(parseArgs(["status"])).toEqual({ name: "status", json: false });
    expect(parseArgs(["status", "--json"])).toEqual({ name: "status", json: true });
    expect(parseArgs(["unlock"])).toEqual({ name: "unlock" });
    expect(parseArgs(["unlock", "--minutes", "15"])).toEqual({ name: "unlock", minutes: 15 });
    expect(parseArgs(["unlock", "--minutes=90"])).toEqual({ name: "unlock", minutes: 90 });
    expect(parseArgs(["login", "codex"])).toEqual({
      name: "login",
      harness: "codex",
      deviceAuth: false,
    });
    expect(parseArgs(["login", "codex", "--device-auth"])).toHaveProperty("deviceAuth", true);
    expect(parseArgs(["login", "claude"])).toHaveProperty("error");
    for (const c of ["lock", "pause", "resume", "daemon"])
      expect(parseArgs([c])).toEqual({ name: c } as never);
  });

  test("there is no way to pass a password, and bad input is refused", () => {
    expect(parseArgs(["unlock", "--password", "x"])).toHaveProperty("error");
    expect(parseArgs(["resume", "--password=x"])).toHaveProperty("error");
    expect(parseArgs(["unlock", "--minutes", "0"])).toHaveProperty("error");
    expect(parseArgs(["unlock", "--minutes", "1.5"])).toHaveProperty("error");
    expect(parseArgs(["unlock", "--minutes"])).toHaveProperty("error");
    expect(parseArgs(["lock", "now"])).toHaveProperty("error");
    expect(parseArgs(["sign"])).toHaveProperty("error");
  });

  test("only loopback daemons are contacted", () => {
    expect(daemonUrl({})).toBe("http://127.0.0.1:4870");
    expect(daemonUrl({ EPU_CHAIN_PORT: "5000" })).toBe("http://127.0.0.1:5000");
    expect(daemonUrl({ EPU_CHAIN_URL: "http://localhost:4870/" })).toBe("http://localhost:4870");
    expect(() => daemonUrl({ EPU_CHAIN_URL: "http://example.com:4870" })).toThrow("loopback");
    expect(() => daemonUrl({ EPU_CHAIN_URL: "https://127.0.0.1:4870" })).toThrow("loopback");
  });

  test("login codex runs Codex's own login and returns its exit code", async () => {
    const calls: string[][] = [];
    const t = io({
      codexLogin: async (args) => {
        calls.push(args);
        return 3;
      },
    });
    expect(await run(["login", "codex", "--device-auth"], t.io)).toBe(3);
    expect(calls).toEqual([["--device-auth"]]);
  });

  test("a usage error exits 2 and prints usage", async () => {
    const t = io();
    expect(await run(["frobnicate"], t.io)).toBe(2);
    expect(t.err.join("")).toContain("Usage: epu-chain");
  });
});

describe("without a terminal", () => {
  for (const cmd of ["unlock", "resume"]) {
    test(`${cmd} refuses before asking for or sending anything`, async () => {
      let fetched = false;
      const t = io({
        isTTY: false,
        fetch: (async () => {
          fetched = true;
          return new Response("{}");
        }) as unknown as typeof fetch,
      });
      expect(await run([cmd], t.io)).toBe(1);
      expect(t.err.join("")).toContain("interactive terminal");
      expect(t.prompts).toEqual([]);
      expect(fetched).toBe(false);
    });
  }

  test("status, lock and pause need no password", async () => {
    const t = io({
      isTTY: false,
      fetch: (async () =>
        Response.json({
          wallet: "locked",
          approvalMode: "ask",
          paused: false,
          activeProfile: null,
          account: null,
          pendingApprovals: 0,
        })) as unknown as typeof fetch,
    });
    expect(await run(["status"], t.io)).toBe(0);
    expect(await run(["lock"], t.io)).toBe(0);
    expect(await run(["pause"], t.io)).toBe(0);
    expect(t.prompts).toEqual([]);
  });
});

describe("against a running daemon", () => {
  let h: Harness;
  let env: Record<string, string>;

  beforeAll(async () => {
    h = await startDaemon({ serve: true });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    env = { EPU_CHAIN_URL: h.url };
  });
  afterAll(async () => {
    await h.cleanup();
  });

  test("status reports a sealed daemon", async () => {
    const t = io({ env });
    expect(await run(["status"], t.io)).toBe(0);
    expect(t.out.join("")).toContain("sealed");
    const j = io({ env });
    expect(await run(["status", "--json"], j.io)).toBe(0);
    expect(JSON.parse(j.out.join("")).wallet).toBe("sealed");
  });

  test("unlock signs in and unlocks, logged as the CLI", async () => {
    const t = io({ env });
    expect(await run(["unlock", "--minutes", "15"], t.io)).toBe(0);
    expect(t.prompts).toEqual(["Wallet password: "]);
    expect(h.app.wallet.state).toBe("unlocked");
    const entry = h.app.store.listActivity({ types: ["wallet.unlock"] })[0];
    expect(entry?.source).toBe("cli");
    expect(entry?.detail).toEqual({ minutes: 15 });
  });

  test("lock locks", async () => {
    const t = io({ env });
    expect(await run(["lock"], t.io)).toBe(0);
    expect(h.app.wallet.state).toBe("locked");
  });

  test("pause, then resume with the password", async () => {
    h.app.store.setPolicy({ ...h.app.policy(), approvalMode: "autopilot", paused: false });
    expect(await run(["pause"], io({ env }).io)).toBe(0);
    expect(h.app.status().paused).toBe(true);
    const t = io({ env });
    expect(await run(["resume"], t.io)).toBe(0);
    expect(h.app.status().paused).toBe(false);
    expect(h.app.store.listActivity({ types: ["autopilot.resume"] })[0]?.source).toBe("cli");
  });

  test("a wrong password is reported and changes nothing", async () => {
    const t = io({ env, readPassword: async () => "not the password" });
    expect(await run(["unlock"], t.io)).toBe(1);
    expect(t.err.join("")).toMatch(/password/i);
    expect(h.app.wallet.state).toBe("locked");
  });

  test("a stopped daemon gets a hint", async () => {
    const t = io({ env: { EPU_CHAIN_URL: "http://127.0.0.1:9" } });
    expect(await run(["status"], t.io)).toBe(1);
    expect(t.err.join("")).toContain("epu-chain daemon");
  });
});

test("status text names every field", () => {
  const text = formatStatus({
    wallet: "unlocked",
    approvalMode: "autopilot",
    paused: true,
    activeProfile: { id: "mainnet-fork", chainId: 1, fork: true },
    account: "0x0000000000000000000000000000000000000001",
    pendingApprovals: 2,
  });
  expect(text).toContain("unlocked");
  expect(text).toContain("Autopilot (paused)");
  expect(text).toContain("mainnet-fork (chain 1, local fork)");
  expect(text).toContain("Pending approvals: 2");
});
