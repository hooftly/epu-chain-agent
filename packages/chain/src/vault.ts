import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
} from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { type Address, AppError } from "@epu-chain/shared";
import { getAddress } from "viem";
import { z } from "zod";

const scrypt = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

/** Names of the Secrets the vault may hold. */
export const SecretName = z
  .string()
  .regex(
    /^(rpc\.[a-z0-9-]+|uniswap\.tradingApiKey|anthropic\.apiKey|openai\.[a-z0-9-]+\.apiKey)$/,
    {
      message: "unknown secret name",
    },
  );
export type SecretName = z.output<typeof SecretName>;

const VaultFileSchema = z.object({
  version: z.literal(1),
  owner: z.string(),
  kdf: z.object({
    name: z.literal("scrypt"),
    N: z.number().int().positive(),
    r: z.number().int().positive(),
    p: z.number().int().positive(),
    salt: z.string(),
  }),
  cipher: z.object({ name: z.literal("aes-256-gcm"), iv: z.string(), tag: z.string() }),
  ciphertext: z.string(),
});
export type VaultFile = z.output<typeof VaultFileSchema>;

export interface KdfParams {
  N: number;
  r: number;
  p: number;
}
export const DEFAULT_VAULT_KDF: KdfParams = { N: 1 << 17, r: 8, p: 1 };

async function deriveKey(password: string, salt: Buffer, kdf: KdfParams): Promise<Buffer> {
  if (password.length === 0) throw new AppError("EmptyPassword", "a password is required");
  return scrypt(password, salt, 32, { ...kdf, maxmem: 256 * kdf.N * kdf.r + 1024 * 1024 });
}

/** Authenticated header: changing the owner, salt or KDF settings in the file breaks decryption. */
function aad(owner: Address, salt: Buffer, kdf: KdfParams): Buffer {
  return Buffer.from(
    `epu-chain-agent-vault:v1:${owner}:${salt.toString("base64")}:${kdf.N}:${kdf.r}:${kdf.p}`,
  );
}

function seal(
  key: Buffer,
  header: Buffer,
  plaintext: string,
): { iv: string; tag: string; ciphertext: string } {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function unseal(key: Buffer, header: Buffer, file: VaultFile): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(file.cipher.iv, "base64"));
  decipher.setAAD(header);
  decipher.setAuthTag(Buffer.from(file.cipher.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(file.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

async function writeAtomic(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** An open vault. The derived key stays in memory so writes can re-encrypt; it is never exported. */
export class Vault {
  readonly #path: string;
  #owner: Address;
  #key: Buffer;
  #salt: Buffer;
  #kdf: KdfParams;
  #secrets: Map<SecretName, string>;

  private constructor(
    path: string,
    owner: Address,
    key: Buffer,
    salt: Buffer,
    kdf: KdfParams,
    secrets: Map<SecretName, string>,
  ) {
    this.#path = path;
    this.#owner = owner;
    this.#key = key;
    this.#salt = salt;
    this.#kdf = kdf;
    this.#secrets = secrets;
  }

  /** Create a new, empty vault bound to the owner's account. Refuses to replace an existing file. */
  static async create(
    path: string,
    owner: Address,
    password: string,
    kdf: KdfParams = DEFAULT_VAULT_KDF,
  ): Promise<Vault> {
    if (existsSync(path)) throw new AppError("BadRequest", "a vault already exists");
    const salt = randomBytes(16);
    const vault = new Vault(
      path,
      getAddress(owner),
      await deriveKey(password, salt, kdf),
      salt,
      kdf,
      new Map(),
    );
    await vault.#persist();
    return vault;
  }

  /** Open an existing vault. A wrong password or a modified file fails with WrongPassword. */
  static async open(path: string, password: string): Promise<Vault> {
    const file = VaultFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
    const salt = Buffer.from(file.kdf.salt, "base64");
    const kdf = { N: file.kdf.N, r: file.kdf.r, p: file.kdf.p };
    const key = await deriveKey(password, salt, kdf);
    const owner = getAddress(file.owner);
    let plaintext: string;
    try {
      plaintext = unseal(key, aad(owner, salt, kdf), file);
    } catch {
      throw new AppError("WrongPassword", "the password does not open the vault");
    }
    const entries = Object.entries(JSON.parse(plaintext) as Record<string, string>);
    const secrets = new Map<SecretName, string>();
    for (const [name, value] of entries) secrets.set(SecretName.parse(name), value);
    return new Vault(path, owner, key, salt, kdf, secrets);
  }

  get owner(): Address {
    return this.#owner;
  }

  get(name: SecretName): string | undefined {
    return this.#secrets.get(SecretName.parse(name));
  }

  has(name: SecretName): boolean {
    return this.#secrets.has(SecretName.parse(name));
  }

  names(): SecretName[] {
    return [...this.#secrets.keys()].sort();
  }

  /** The last three characters of a stored Secret, for display as "…abc". */
  hint(name: SecretName): string | null {
    const value = this.get(name);
    return value === undefined ? null : value.slice(-3);
  }

  /** Every stored value, for leak scanning only. Callers must not log or return it. */
  values(): string[] {
    return [...this.#secrets.values()];
  }

  async set(name: SecretName, value: string): Promise<void> {
    if (value.length === 0) throw new AppError("BadRequest", "a secret value is required");
    this.#secrets.set(SecretName.parse(name), value);
    await this.#persist();
  }

  async delete(name: SecretName): Promise<void> {
    this.#secrets.delete(SecretName.parse(name));
    await this.#persist();
  }

  /** True when `password` is the one the vault is currently encrypted under. */
  async checkPassword(password: string): Promise<boolean> {
    if (password.length === 0) return false;
    const key = await deriveKey(password, this.#salt, this.#kdf);
    return timingSafeEqual(key, this.#key);
  }

  /**
   * Re-encrypt the vault for a different owner account and password, with a fresh salt.
   * Requires the current password as well; the caller checks the new one against the new Keystore.
   */
  async rebind(newOwner: Address, oldPassword: string, newPassword: string): Promise<void> {
    if (!(await this.checkPassword(oldPassword))) {
      throw new AppError("WrongPassword", "the current password does not open the vault");
    }
    const salt = randomBytes(16);
    this.#key = await deriveKey(newPassword, salt, this.#kdf);
    this.#salt = salt;
    this.#owner = getAddress(newOwner);
    await this.#persist();
  }

  async #persist(): Promise<void> {
    const body = JSON.stringify(Object.fromEntries([...this.#secrets.entries()].sort()));
    const sealed = seal(this.#key, aad(this.#owner, this.#salt, this.#kdf), body);
    const file: VaultFile = {
      version: 1,
      owner: this.#owner,
      kdf: { name: "scrypt", ...this.#kdf, salt: this.#salt.toString("base64") },
      cipher: { name: "aes-256-gcm", iv: sealed.iv, tag: sealed.tag },
      ciphertext: sealed.ciphertext,
    };
    await writeAtomic(this.#path, `${JSON.stringify(file, null, 2)}\n`);
  }
}
