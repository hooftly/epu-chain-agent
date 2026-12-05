import { afterAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { type Harness, PASSWORD, startDaemon } from "../../apps/daemon/test/helpers.ts";
import {
  type DemoIo,
  parseDemoArgs,
  prepareDemo,
  rpc,
  startFork,
  upstreamRelay,
} from "../demo-fork.ts";

describe("demo fork options and relay", () => {
  test("options have defaults and are checked", () => {
    expect(parseDemoArgs([])).toEqual({ eth: 10, port: 8546 });
    expect(parseDemoArgs(["--eth", "2.5", "--port", "9000", "--block", "21000000"])).toEqual({
      eth: 2.5,
      port: 9000,
      block: 21_000_000,
    });
    expect(parseDemoArgs(["--port", "1.5"])).toHaveProperty("error");
    expect(parseDemoArgs(["--eth"])).toHaveProperty("error");
    expect(parseDemoArgs(["--rpc", "http://x"])).toHaveProperty("error");
  });

  test("the relay forwards JSON-RPC and never echoes the upstream URL", async () => {
    const seen: string[] = [];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        seen.push(await req.text());
        return Response.json({ jsonrpc: "2.0", id: 1, result: "0x1" });
      },
    });
    const relay = upstreamRelay(`http://127.0.0.1:${upstream.port}/secret-path-key`);
    try {
      expect(await rpc(relay.url, "eth_chainId", [])).toBe("0x1");
      expect(seen[0]).toContain("eth_chainId");
    } finally {
      relay.stop();
      upstream.stop(true);
    }
    const dead = upstreamRelay("http://127.0.0.1:9/secret-path-key");
    try {
      const res = await fetch(dead.url, { method: "POST", body: "{}" });
      expect(res.status).toBe(502);
      expect(await res.text()).not.toContain("secret-path-key");
    } finally {
      dead.stop();
    }
  });
});

const upstream = process.env.ETH_MAINNET;
const anvil = Bun.which("anvil");

describe.skipIf(!upstream || !anvil)("demo fork against a real mainnet fork", () => {
  const stops: (() => Promise<void>)[] = [];
  afterAll(async () => {
    for (const s of stops.reverse()) await s();
  });

  const io = (answers: { confirm?: boolean; key?: string } = {}) => {
    const out: string[] = [];
    const prompts: string[] = [];
    const t: DemoIo = {
      out: (s) => out.push(s),
      readPassword: async (p) => {
        prompts.push(p);
        return p.startsWith("Uniswap") ? (answers.key ?? "") : PASSWORD;
      },
      confirm: async () => answers.confirm ?? true,
      fetch,
    };
    return { io: t, out, prompts };
  };

  const daemon = async (): Promise<Harness> => {
    const h = await startDaemon({ serve: true });
    stops.push(() => h.cleanup());
    return h;
  };

  test("a fresh app gets a funded fork-only wallet on the active fork", async () => {
    const fork = await startFork(upstream as string, { port: 18546 });
    stops.push(fork.stop);
    // The upstream URL is not in Anvil's arguments.
    const cmdline = (await readFile(`/proc/${fork.pid}/cmdline`, "utf8")).split("\0");
    expect(cmdline.some((a) => a.includes(upstream as string))).toBe(false);

    const h = await daemon();
    const t = io({ key: "test-trading-key" });
    const r = await prepareDemo(t.io, h.url, fork.url, { eth: 3 });
    expect(r.keystore).toBe("demo-fork");
    expect(t.prompts).toEqual([
      "New wallet password: ",
      "Repeat the password: ",
      expect.stringContaining("Uniswap Trading API key"),
    ]);
    const status = h.app.status();
    expect(status.activeProfile?.id).toBe("mainnet-fork");
    expect(status.account).toBe(r.address as `0x${string}`);
    expect(h.app.wallet.keystore().forkOnly).toBe(true);
    expect(h.app.wallet.vault().get("uniswap.tradingApiKey")).toBe("test-trading-key");
    expect(BigInt((await rpc(fork.url, "eth_getBalance", [r.address, "latest"])) as string)).toBe(
      3n * 10n ** 18n,
    );
  }, 120_000);

  test("an app with a real keystore switches to a new fork-only one only when confirmed", async () => {
    const fork = await startFork(upstream as string, { port: 18548 });
    stops.push(fork.stop);
    const h = await daemon();
    await h.app.wallet.setup({ mode: "create", name: "main", password: PASSWORD });
    h.app.wallet.seal();

    await expect(
      prepareDemo(io({ confirm: false }).io, h.url, fork.url, { eth: 1 }),
    ).rejects.toThrow("a fork-only keystore must be active");
    expect(h.app.wallet.keystore().name).toBe("main");

    const r = await prepareDemo(io().io, h.url, fork.url, { eth: 1 });
    expect(r.keystore).toBe("demo-fork");
    expect(h.app.store.activeKeystore()?.name).toBe("demo-fork");
    expect(h.app.status().activeProfile?.id).toBe("mainnet-fork");
  }, 120_000);
});
