import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_CHAINS_DIR } from "@epu-chain/chain";
import { assetPaths, SOURCE_ASSETS } from "../src/assets.ts";
import { loadConfig } from "../src/config.ts";
import { INSTRUCTIONS_PATH, shimCommand } from "../src/harness/shim.ts";

describe("where the Daemon finds its files", () => {
  test("a checkout uses the source tree and bundles the shim itself", () => {
    expect(assetPaths({})).toEqual(SOURCE_ASSETS);
    expect(SOURCE_ASSETS.chainsDir).toBe(REPO_CHAINS_DIR);
    expect(SOURCE_ASSETS.instructions).toBe(INSTRUCTIONS_PATH);
    expect(SOURCE_ASSETS.webDir.endsWith(join("apps", "web", "dist"))).toBe(true);
    expect(SOURCE_ASSETS.shim).toBeNull();
    expect(loadConfig({ HOME: "/home/u" }).chainDirs[0]).toBe(REPO_CHAINS_DIR);
  });

  test("EPU_CHAIN_ASSETS_DIR points every shipped file at the bundle", () => {
    const env = { HOME: "/home/u", EPU_CHAIN_ASSETS_DIR: "/opt/app" };
    expect(assetPaths(env)).toEqual({
      webDir: "/opt/app/web",
      chainsDir: "/opt/app/chains",
      instructions: "/opt/app/instructions.md",
      shim: "/opt/app/shim.js",
    });
    // The user's own chains still load after the shipped ones.
    expect(loadConfig(env).chainDirs).toEqual([
      "/opt/app/chains",
      "/home/u/.config/epu-chain-agent/chains",
    ]);
  });

  test("a relative assets folder is refused", () => {
    expect(() => assetPaths({ EPU_CHAIN_ASSETS_DIR: "resources/app" })).toThrow("absolute");
  });

  test("a prebuilt shim is run as it is, by this Bun", async () => {
    const dir = await mkdtemp(join(tmpdir(), "epu-assets-"));
    try {
      const shim = join(dir, "shim.js");
      await writeFile(shim, "");
      expect(await shimCommand(join(dir, "run"), shim)()).toEqual({
        command: process.execPath,
        args: [shim],
      });
      await expect(shimCommand(join(dir, "run"), join(dir, "gone.js"))()).rejects.toThrow(
        "prebuilt MCP shim is missing",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
