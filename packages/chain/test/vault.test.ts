import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAppError } from "@epu-chain/shared";
import { DEFAULT_VAULT_KDF, type KdfParams, Vault } from "../src/vault.ts";

const KDF: KdfParams = { N: 1 << 10, r: 8, p: 1 };
const OWNER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const PASSWORD = "owner password";
const RPC = "https://rpc.example.invalid/v2/super-secret-key-123";

let dir: string;
let n = 0;
const nextPath = () => join(dir, `vault-${n++}.json`);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "epu-chain-vault-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function expectCode(p: Promise<unknown>, code: Parameters<typeof isAppError>[1]) {
  const err = await p.then(
    () => undefined,
    (e) => e,
  );
  expect(isAppError(err, code)).toBe(true);
}

describe("Vault", () => {
  test("round-trips secrets through the file", async () => {
    const path = nextPath();
    const vault = await Vault.create(path, OWNER, PASSWORD, KDF);
    await vault.set("rpc.mainnet", RPC);
    await vault.set("uniswap.tradingApiKey", "uni-key-abc");
    const reopened = await Vault.open(path, PASSWORD);
    expect(reopened.owner).toBe(OWNER);
    expect(reopened.get("rpc.mainnet")).toBe(RPC);
    expect(reopened.names()).toEqual(["rpc.mainnet", "uniswap.tradingApiKey"]);
    expect(reopened.hint("uniswap.tradingApiKey")).toBe("abc");
    await reopened.delete("rpc.mainnet");
    expect((await Vault.open(path, PASSWORD)).has("rpc.mainnet")).toBe(false);
  });

  test("works at the default scrypt cost", async () => {
    const path = nextPath();
    await Vault.create(path, OWNER, PASSWORD);
    const file = JSON.parse(await readFile(path, "utf8"));
    expect(file.kdf).toMatchObject(DEFAULT_VAULT_KDF);
    expect((await Vault.open(path, PASSWORD)).owner).toBe(OWNER);
  }, 30_000);

  test("the file is owner-only and holds no plaintext", async () => {
    const path = nextPath();
    const vault = await Vault.create(path, OWNER, PASSWORD, KDF);
    await vault.set("rpc.mainnet", RPC);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const text = await readFile(path, "utf8");
    for (const needle of [RPC, "super-secret", "rpc.mainnet", PASSWORD]) {
      expect(text).not.toContain(needle);
    }
  });

  test("a wrong password fails closed", async () => {
    const path = nextPath();
    await Vault.create(path, OWNER, PASSWORD, KDF);
    await expectCode(Vault.open(path, "not the password"), "WrongPassword");
    await expectCode(Vault.open(path, ""), "EmptyPassword");
  });

  test("tampering with the ciphertext, owner or KDF settings is detected", async () => {
    const path = nextPath();
    const vault = await Vault.create(path, OWNER, PASSWORD, KDF);
    await vault.set("rpc.mainnet", RPC);
    const original = JSON.parse(await readFile(path, "utf8"));

    const flipped = Buffer.from(original.ciphertext, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const tampered = [
      { ...original, ciphertext: flipped.toString("base64") },
      { ...original, owner: OTHER },
      { ...original, kdf: { ...original.kdf, N: KDF.N * 2 } },
      { ...original, cipher: { ...original.cipher, tag: Buffer.alloc(16).toString("base64") } },
    ];
    for (const file of tampered) {
      await writeFile(path, JSON.stringify(file));
      await expectCode(Vault.open(path, PASSWORD), "WrongPassword");
    }
  });

  test("refuses to replace an existing vault and rejects unknown secret names", async () => {
    const path = nextPath();
    const vault = await Vault.create(path, OWNER, PASSWORD, KDF);
    await expectCode(Vault.create(path, OWNER, PASSWORD, KDF), "BadRequest");
    expect(() => vault.get("aws.secret" as never)).toThrow();
    await expect(vault.set("rpc.mainnet", "")).rejects.toThrow();
  });

  test("checkPassword accepts only the current password", async () => {
    const vault = await Vault.create(nextPath(), OWNER, PASSWORD, KDF);
    expect(await vault.checkPassword(PASSWORD)).toBe(true);
    expect(await vault.checkPassword("nope")).toBe(false);
    expect(await vault.checkPassword("")).toBe(false);
  });

  test("rebind needs the current password and re-encrypts for the new owner", async () => {
    const path = nextPath();
    const vault = await Vault.create(path, OWNER, PASSWORD, KDF);
    await vault.set("rpc.mainnet", RPC);
    const before = JSON.parse(await readFile(path, "utf8"));

    await expectCode(vault.rebind(OTHER, "wrong", "new password"), "WrongPassword");
    expect((await Vault.open(path, PASSWORD)).owner).toBe(OWNER);

    await vault.rebind(OTHER, PASSWORD, "new password");
    const after = JSON.parse(await readFile(path, "utf8"));
    expect(after.kdf.salt).not.toBe(before.kdf.salt);
    await expectCode(Vault.open(path, PASSWORD), "WrongPassword");
    const reopened = await Vault.open(path, "new password");
    expect(reopened.owner).toBe(OTHER);
    expect(reopened.get("rpc.mainnet")).toBe(RPC);
  });
});
