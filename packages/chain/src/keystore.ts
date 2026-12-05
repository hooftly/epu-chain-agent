import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type Address, AppError } from "@epu-chain/shared";
import { decryptKeystoreJson, encryptKeystoreJson, isKeystoreJson, Wallet } from "ethers";
import { getAddress, type Hex } from "viem";

/** Foundry's default keystore directory, used by `cast --account <name>`. */
export function foundryKeystoreDir(env: Record<string, string | undefined> = process.env): string {
  return join(env.HOME || homedir(), ".foundry", "keystores");
}

export interface KeystoreRef {
  name: string;
  path: string;
  /** Known from the file when it records one; Foundry's own files do not, so null until first unlock. */
  address: Address | null;
}

const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** scrypt cost for keystores this App writes (Foundry's own default is 2^13). */
export const DEFAULT_SCRYPT_N = 1 << 17;

function checkName(name: string): void {
  if (!NAME_RE.test(name) || name === "." || name === "..") {
    throw new AppError(
      "BadRequest",
      "keystore name may use letters, digits, '.', '_' and '-' (max 64)",
    );
  }
}

function checkPassword(password: string): void {
  if (password.length === 0) throw new AppError("EmptyPassword", "a keystore password is required");
}

function addressFromJson(json: string): Address | null {
  try {
    const parsed = JSON.parse(json) as { address?: unknown };
    if (typeof parsed.address !== "string") return null;
    const hex = parsed.address.startsWith("0x") ? parsed.address : `0x${parsed.address}`;
    return getAddress(hex);
  } catch {
    return null;
  }
}

/** List the keystore files in a directory. Files that are not v3 keystores are skipped. */
export async function listFoundryKeystores(
  dir: string = foundryKeystoreDir(),
): Promise<KeystoreRef[]> {
  if (!existsSync(dir)) return [];
  const refs: KeystoreRef[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (!NAME_RE.test(name)) continue;
    const path = join(dir, name);
    let json: string;
    try {
      json = await readFile(path, "utf8");
    } catch {
      continue;
    }
    if (!isKeystoreJson(json)) continue;
    refs.push({ name, path, address: addressFromJson(json) });
  }
  return refs;
}

async function writeNew(dir: string, name: string, json: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  if (existsSync(path)) {
    throw new AppError("KeystoreExists", `a keystore named "${name}" already exists`);
  }
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  await writeFile(tmp, json, { mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  if (existsSync(path)) {
    throw new AppError("KeystoreExists", `a keystore named "${name}" already exists`);
  }
  await rename(tmp, path);
  return path;
}

async function encrypt(privateKey: Hex, password: string, scryptN: number): Promise<string> {
  const wallet = new Wallet(privateKey);
  const json = await encryptKeystoreJson({ address: wallet.address, privateKey }, password, {
    scrypt: { N: scryptN },
  });
  // ethers writes "Crypto"; Foundry's parser accepts only the lowercase key from the v3 spec.
  const { Crypto, ...rest } = JSON.parse(json) as Record<string, unknown>;
  return JSON.stringify({ ...rest, crypto: Crypto });
}

export interface WriteOptions {
  dir?: string;
  scryptN?: number;
}

/** Create a keystore for a new random key. The password must not be empty. */
export async function createKeystore(
  name: string,
  password: string,
  opts: WriteOptions = {},
): Promise<KeystoreRef> {
  checkName(name);
  checkPassword(password);
  const wallet = Wallet.createRandom();
  const json = await encrypt(wallet.privateKey as Hex, password, opts.scryptN ?? DEFAULT_SCRYPT_N);
  const path = await writeNew(opts.dir ?? foundryKeystoreDir(), name, json);
  return { name, path, address: getAddress(wallet.address) };
}

/** Encrypt an existing private key into a new keystore. The password must not be empty. */
export async function importPrivateKey(
  name: string,
  password: string,
  privateKey: Hex,
  opts: WriteOptions = {},
): Promise<KeystoreRef> {
  checkName(name);
  checkPassword(password);
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new AppError("BadRequest", "expected a 32-byte hex private key");
  }
  const json = await encrypt(privateKey, password, opts.scryptN ?? DEFAULT_SCRYPT_N);
  const path = await writeNew(opts.dir ?? foundryKeystoreDir(), name, json);
  return { name, path, address: addressFromJson(json) };
}

export interface DecryptedKey {
  address: Address;
  privateKey: Hex;
}

/** Decrypt a keystore. A wrong password fails with WrongPassword. */
export async function decryptKeystore(
  ref: Pick<KeystoreRef, "path">,
  password: string,
): Promise<DecryptedKey> {
  checkPassword(password);
  const json = await readFile(ref.path, "utf8");
  try {
    const account = await decryptKeystoreJson(json, password);
    return { address: getAddress(account.address), privateKey: account.privateKey as Hex };
  } catch {
    throw new AppError("WrongPassword", `could not unlock keystore "${basename(ref.path)}"`);
  }
}
