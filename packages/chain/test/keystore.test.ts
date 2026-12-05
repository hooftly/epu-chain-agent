import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAppError } from "@epu-chain/shared";
import { Wallet } from "ethers";
import type { Hex } from "viem";
import {
  createKeystore,
  DEFAULT_SCRYPT_N,
  decryptKeystore,
  foundryKeystoreDir,
  importPrivateKey,
  listFoundryKeystores,
} from "../src/keystore.ts";

// Cheap scrypt for most tests; one test below uses the real default.
const FAST = { scryptN: 1 << 10 };
const PASSWORD = "correct horse battery staple";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "epu-chain-keystore-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("createKeystore", () => {
  test("writes an owner-only file that decrypts to the reported address", async () => {
    const ref = await createKeystore("alpha", PASSWORD, { ...FAST, dir });
    expect((await stat(ref.path)).mode & 0o777).toBe(0o600);
    const key = await decryptKeystore(ref, PASSWORD);
    expect(key.address).toBe(ref.address as `0x${string}`);
    expect(new Wallet(key.privateKey).address).toBe(key.address);
  });

  test("refuses an empty password before writing anything", async () => {
    const err = await createKeystore("empty", "", { ...FAST, dir }).catch((e) => e);
    expect(isAppError(err, "EmptyPassword")).toBe(true);
    expect(existsSync(join(dir, "empty"))).toBe(false);
  });

  test("refuses to overwrite an existing name", async () => {
    await createKeystore("taken", PASSWORD, { ...FAST, dir });
    const err = await createKeystore("taken", PASSWORD, { ...FAST, dir }).catch((e) => e);
    expect(isAppError(err, "KeystoreExists")).toBe(true);
  });

  test("refuses names that could escape the directory", async () => {
    for (const name of ["../evil", "a/b", "..", ""]) {
      const err = await createKeystore(name, PASSWORD, { ...FAST, dir }).catch((e) => e);
      expect(isAppError(err, "BadRequest")).toBe(true);
    }
  });

  test("leaves no temporary files behind", async () => {
    const leftovers = (await readdir(dir)).filter((f) => f.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});

describe("importPrivateKey", () => {
  test("round-trips a known key", async () => {
    const wallet = Wallet.createRandom();
    const ref = await importPrivateKey("imported", PASSWORD, wallet.privateKey as Hex, {
      ...FAST,
      dir,
    });
    expect(ref.address).toBe(wallet.address as `0x${string}`);
    const key = await decryptKeystore(ref, PASSWORD);
    expect(key.privateKey).toBe(wallet.privateKey as Hex);
  });

  test("rejects malformed keys and empty passwords", async () => {
    const bad = await importPrivateKey("bad", PASSWORD, "0x1234", { ...FAST, dir }).catch((e) => e);
    expect(isAppError(bad, "BadRequest")).toBe(true);
    const key = Wallet.createRandom().privateKey as Hex;
    const empty = await importPrivateKey("bad", "", key, { ...FAST, dir }).catch((e) => e);
    expect(isAppError(empty, "EmptyPassword")).toBe(true);
  });
});

describe("decryptKeystore", () => {
  test("a wrong password fails with WrongPassword and no key material", async () => {
    const ref = await createKeystore("beta", PASSWORD, { ...FAST, dir });
    const err = await decryptKeystore(ref, "wrong password").catch((e) => e);
    expect(isAppError(err, "WrongPassword")).toBe(true);
    expect(err.message).not.toContain(PASSWORD);
  });
});

describe("listFoundryKeystores", () => {
  test("lists keystore files and skips everything else", async () => {
    await writeFile(join(dir, "notes.txt"), "not a keystore");
    await writeFile(join(dir, "broken"), "{");
    const names = (await listFoundryKeystores(dir)).map((r) => r.name);
    expect(names).toContain("alpha");
    expect(names).toContain("imported");
    expect(names).not.toContain("notes.txt");
    expect(names).not.toContain("broken");
  });

  test("a missing directory lists nothing", async () => {
    expect(await listFoundryKeystores(join(dir, "missing"))).toEqual([]);
  });

  test("defaults to Foundry's keystore directory", () => {
    expect(foundryKeystoreDir({ HOME: "/h" })).toBe("/h/.foundry/keystores");
  });
});

const cast = Bun.which("cast");

describe.skipIf(!cast)("Foundry cross-check (Property 11)", () => {
  // The only place a password appears on a command line; the keystore is a throwaway.
  async function castAddress(path: string, password: string): Promise<string> {
    const proc = Bun.spawn(
      [cast as string, "wallet", "address", "--keystore", path, "--password", password],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const out = (await new Response(proc.stdout).text()).trim();
    expect(await proc.exited).toBe(0);
    return out;
  }

  test("cast derives the same address from a keystore created at the default cost", async () => {
    const ref = await createKeystore("cast-default", PASSWORD, { dir });
    expect(DEFAULT_SCRYPT_N).toBe(1 << 17);
    expect(await castAddress(ref.path, PASSWORD)).toBe(ref.address as string);
  }, 60_000);

  test("a keystore made by cast lists without an address and decrypts here", async () => {
    const proc = Bun.spawn([cast as string, "wallet", "new", dir, "from-cast"], {
      env: { ...process.env, CAST_PASSWORD: PASSWORD },
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const ref = (await listFoundryKeystores(dir)).find((r) => r.name === "from-cast");
    expect(ref?.address).toBeNull();
    const key = await decryptKeystore(ref as { path: string }, PASSWORD);
    expect(out).toContain(key.address);
  });

  test("cast derives the same address from an imported key", async () => {
    const wallet = Wallet.createRandom();
    const ref = await importPrivateKey("cast-import", PASSWORD, wallet.privateKey as Hex, {
      ...FAST,
      dir,
    });
    expect(await castAddress(ref.path, PASSWORD)).toBe(wallet.address);
  });
});
