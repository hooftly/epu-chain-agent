import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, PASSWORD } from "../../apps/daemon/test/helpers.ts";
import { bundleAssets, MARKER } from "../desktop-bundle.ts";

const dirs: string[] = [];
const temp = async () => {
  const d = await mkdtemp(join(tmpdir(), "epu-desktop-"));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/** A stand-in for the Vite build, so the test does not depend on it. */
async function fakeWeb(): Promise<string> {
  const web = join(await temp(), "dist");
  await mkdir(join(web, "assets"), { recursive: true });
  await writeFile(join(web, "index.html"), "<!doctype html><title>bundled ui</title>");
  return web;
}

describe("desktop asset bundle", () => {
  test("never replaces a folder it did not make", async () => {
    const out = await temp();
    await writeFile(join(out, "notes.txt"), "keep me");
    await expect(bundleAssets(out, { webDist: await fakeWeb() })).rejects.toThrow(
      "was not made by this script",
    );
    expect(await readdir(out)).toEqual(["notes.txt"]);
    await expect(bundleAssets("relative/out")).rejects.toThrow("absolute");
  });

  test("the bundled Daemon serves the UI and the shipped chains, and stops on SIGTERM", async () => {
    const out = join(await temp(), "app");
    const web = await fakeWeb();
    await bundleAssets(out, { webDist: web });
    // A second run replaces its own folder.
    await bundleAssets(out, { webDist: web });
    expect((await readdir(out)).sort()).toEqual(
      [MARKER, "chains", "daemon.js", "instructions.md", "licenses", "shim.js", "web"].sort(),
    );

    const state = await temp();
    const port = freePort();
    const base = `http://127.0.0.1:${port}`;
    const daemon = Bun.spawn(["bun", join(out, "daemon.js")], {
      // Run from an unrelated folder: nothing may come from the source tree.
      cwd: state,
      env: {
        PATH: process.env.PATH,
        HOME: state,
        EPU_CHAIN_ASSETS_DIR: out,
        EPU_CHAIN_DATA_DIR: join(state, "data"),
        EPU_CHAIN_RUNTIME_DIR: join(state, "run"),
        EPU_CHAIN_KEYSTORE_DIR: join(state, "keystores"),
        XDG_CONFIG_HOME: join(state, "config"),
        EPU_CHAIN_PORT: String(port),
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      let status: Response | null = null;
      for (let i = 0; i < 100 && !status?.ok; i++) {
        status = await fetch(`${base}/api/status`).catch(() => null);
        if (!status?.ok) await Bun.sleep(100);
      }
      expect(await (status as Response).json()).toMatchObject({ needsSetup: true });
      expect(await (await fetch(`${base}/`)).text()).toContain("bundled ui");

      const post = (path: string, body: unknown, token?: string) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body),
        });
      expect(
        (await post("/api/setup/keystore", { mode: "create", name: "t", password: PASSWORD }))
          .status,
      ).toBe(201);
      const { ownerToken } = (await (
        await post("/api/owner/login", { password: PASSWORD })
      ).json()) as { ownerToken: string };
      const chains = (await (
        await fetch(`${base}/api/owner/chains`, {
          headers: { authorization: `Bearer ${ownerToken}` },
        })
      ).json()) as { id: string }[];
      expect(chains.map((c) => c.id).sort()).toEqual(["mainnet", "mainnet-fork"]);
    } finally {
      daemon.kill("SIGTERM");
    }
    expect(await daemon.exited).toBe(0);

    // The prebuilt shim is a runnable bundle: it starts and asks for its session settings.
    const shim = Bun.spawn(["bun", join(out, "shim.js")], {
      cwd: state,
      env: { PATH: process.env.PATH },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await shim.exited).toBe(1);
    expect(await new Response(shim.stderr).text()).toContain(
      "EPU_MCP_URL and EPU_SESSION_TOKEN must be set",
    );
  }, 120_000);
});
