import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ChainProfile, isAppError } from "@epu-chain/shared";
import { getAddress } from "viem";
import {
  activateProfile,
  loadProfiles,
  REPO_CHAINS_DIR,
  requireAddress,
  userChainsDir,
} from "../src/profiles.ts";

const ADDRESS_RE = /0x[0-9a-fA-F]{40}/g;

describe("repository chain profiles", () => {
  test("mainnet and mainnet-fork load and validate", async () => {
    const profiles = await loadProfiles([REPO_CHAINS_DIR]);
    expect([...profiles.keys()].sort()).toEqual(["mainnet", "mainnet-fork"]);
    expect(profiles.get("mainnet")?.fork).toBe(false);
    expect(profiles.get("mainnet-fork")?.fork).toBe(true);
    expect(profiles.get("mainnet-fork")?.chainId).toBe(1);
  });

  test("every address in the files is already checksummed", async () => {
    for (const file of ["mainnet.json", "mainnet-fork.json"]) {
      const text = await readFile(join(REPO_CHAINS_DIR, file), "utf8");
      for (const addr of text.match(ADDRESS_RE) ?? []) expect(addr).toBe(getAddress(addr));
    }
  });

  test("the pinned router is Universal Router 2.1.2", async () => {
    const mainnet = (await loadProfiles([REPO_CHAINS_DIR])).get("mainnet") as ChainProfile;
    expect(mainnet.uniswap.universalRouter).toEqual({
      version: "2.1.2",
      address: "0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85",
    });
  });
});

describe("loadProfiles", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "epu-chain-profiles-"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("a later directory overrides a profile with the same id", async () => {
    const mainnet = JSON.parse(await readFile(join(REPO_CHAINS_DIR, "mainnet.json"), "utf8"));
    await writeFile(join(dir, "mine.json"), JSON.stringify({ ...mainnet, name: "My Ethereum" }));
    const profiles = await loadProfiles([REPO_CHAINS_DIR, dir, join(dir, "missing")]);
    expect(profiles.get("mainnet")?.name).toBe("My Ethereum");
    await rm(join(dir, "mine.json"));
  });

  test("an invalid profile is reported with its file and field", async () => {
    await writeFile(join(dir, "bad.json"), JSON.stringify({ id: "bad", chainId: -1 }));
    const err = await loadProfiles([dir]).catch((e) => e);
    expect(isAppError(err, "InvalidProfile")).toBe(true);
    expect(String(err.message)).toContain("bad.json");
    expect(String(err.message)).toContain("chainId");
    await rm(join(dir, "bad.json"));
  });

  test("userChainsDir follows XDG_CONFIG_HOME", () => {
    expect(userChainsDir({ XDG_CONFIG_HOME: "/cfg", HOME: "/h" })).toBe(
      "/cfg/epu-chain-agent/chains",
    );
    expect(userChainsDir({ HOME: "/h" })).toBe("/h/.config/epu-chain-agent/chains");
  });
});

describe("requireAddress", () => {
  test("fails with UnavailableOnChain when a deployment is missing", async () => {
    const mainnet = (await loadProfiles([REPO_CHAINS_DIR])).get("mainnet") as ChainProfile;
    expect(requireAddress(mainnet, "permit2")).toBe("0x000000000022D473030F116dDEE9F6B43aC78BA3");
    const noV4: ChainProfile = {
      ...mainnet,
      uniswap: { ...mainnet.uniswap, v4StateView: undefined },
    };
    try {
      requireAddress(noV4, "v4StateView");
      throw new Error("expected failure");
    } catch (e) {
      expect(isAppError(e, "UnavailableOnChain")).toBe(true);
    }
  });
});

const anvil = Bun.which("anvil");

describe.skipIf(!anvil)("activateProfile (local anvil)", () => {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const url = `http://127.0.0.1:${port}`;
  let proc: ReturnType<typeof Bun.spawn> | undefined;
  let mainnet: ChainProfile;

  beforeAll(async () => {
    mainnet = (await loadProfiles([REPO_CHAINS_DIR])).get("mainnet") as ChainProfile;
    proc = Bun.spawn([anvil as string, "--port", String(port), "--silent"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 50; i++) {
      const ok = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      }).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) return;
      await Bun.sleep(100);
    }
    throw new Error("anvil did not start");
  });
  afterAll(() => {
    proc?.kill();
  });

  test("refuses an RPC that serves a different chain", async () => {
    const err = await activateProfile(mainnet, url).catch((e) => e);
    expect(isAppError(err, "ChainIdMismatch")).toBe(true);
    expect(err.detail).toEqual({ profileId: "mainnet", expected: 1, reported: 31337 });
  });

  test("accepts an RPC that serves the profile's chain", async () => {
    const local = { ...mainnet, id: "local", chainId: 31337 };
    const active = await activateProfile(local, url);
    expect(await active.client.getChainId()).toBe(31337);
  });

  test("an unreachable RPC is reported without its URL", async () => {
    const secretUrl = "http://127.0.0.1:1/secret-token-path";
    const err = await activateProfile(mainnet, secretUrl, { timeoutMs: 500 }).catch((e) => e);
    expect(isAppError(err, "UpstreamError")).toBe(true);
    expect(JSON.stringify({ m: err.message, d: err.detail })).not.toContain("secret-token-path");
  });
});
