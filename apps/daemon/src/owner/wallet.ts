import { existsSync } from "node:fs";
import {
  createKeystore,
  DEFAULT_VAULT_KDF,
  decryptKeystore,
  importPrivateKey,
  listFoundryKeystores,
  Vault,
} from "@epu-chain/chain";
import { defaultPolicy } from "@epu-chain/policy";
import { type Address, AppError, type ChainProfile, type WalletState } from "@epu-chain/shared";
import type { Hex, TransactionSerializable } from "viem";
import { Signer } from "../actions/signer.ts";
import type { KeystoreRow, Store } from "../store/db.ts";

export type SetupRequest =
  | { mode: "create"; name: string; password: string; forkOnly?: boolean }
  | { mode: "import"; name: string; password: string; privateKey: Hex; forkOnly?: boolean }
  | { mode: "adopt"; name: string; password: string; forkOnly?: boolean };

export interface WalletOptions {
  store: Store;
  vaultPath: string;
  keystoreDir: string;
  profiles: () => ChainProfile[];
  scryptN?: number;
  now?: () => number;
  /** Called when the auto-lock timer fires. */
  onAutoLock?: () => void;
}

/** Sealed → Locked (vault open) → Unlocked (key in memory). Pausing is separate (see the Policy). */
export class Wallet {
  readonly #o: WalletOptions;
  #vault: Vault | null = null;
  #signer: Signer | null = null;
  #lockTimer: ReturnType<typeof setTimeout> | null = null;
  #unlockedUntil: number | null = null;
  readonly #listeners = new Set<(state: WalletState) => void>();

  constructor(o: WalletOptions) {
    this.#o = o;
  }

  get state(): WalletState {
    return this.#vault === null ? "sealed" : this.#signer === null ? "locked" : "unlocked";
  }

  get unlockedUntil(): number | null {
    return this.#unlockedUntil;
  }

  /** The open vault; Tools and routes that need Secrets fail with Sealed until the owner signs in. */
  vault(): Vault {
    if (!this.#vault) throw new AppError("Sealed", "the vault is sealed: ask the owner to sign in");
    return this.#vault;
  }

  /** Vault values for leak checks; empty while sealed. */
  secretValues(): string[] {
    return this.#vault?.values() ?? [];
  }

  keystore(): KeystoreRow {
    const k = this.#o.store.activeKeystore();
    if (!k) throw new AppError("BadRequest", "no keystore is set up yet");
    return k;
  }

  account(): Address | null {
    return this.#o.store.activeKeystore()?.address ?? null;
  }

  onChange(listener: (state: WalletState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #emit(): void {
    for (const l of this.#listeners) l(this.state);
  }

  needsSetup(): boolean {
    return this.#o.store.listKeystores().length === 0;
  }

  /** First run: create, import or adopt the owner's keystore and bind a new vault to it. */
  async setup(req: SetupRequest): Promise<{ address: Address }> {
    if (!this.needsSetup())
      throw new AppError("Forbidden", "setup is only available before a keystore exists");
    if (req.password.length === 0)
      throw new AppError("EmptyPassword", "a keystore password is required");
    if (existsSync(this.#o.vaultPath)) {
      throw new AppError(
        "BadRequest",
        `a vault from an earlier install exists at ${this.#o.vaultPath}; move it aside to set up again`,
      );
    }
    const opts = { dir: this.#o.keystoreDir, scryptN: this.#o.scryptN };
    let path: string;
    let address: Address;
    if (req.mode === "create") {
      const ref = await createKeystore(req.name, req.password, opts);
      [path, address] = [ref.path, ref.address as Address];
    } else if (req.mode === "import") {
      const ref = await importPrivateKey(req.name, req.password, req.privateKey, opts);
      [path, address] = [ref.path, ref.address as Address];
    } else {
      const ref = (await listFoundryKeystores(this.#o.keystoreDir)).find(
        (k) => k.name === req.name,
      );
      if (!ref) throw new AppError("BadRequest", `no Foundry keystore named "${req.name}"`);
      const key = await decryptKeystore(ref, req.password);
      [path, address] = [ref.path, key.address];
    }
    const kdf = this.#o.scryptN ? { ...DEFAULT_VAULT_KDF, N: this.#o.scryptN } : DEFAULT_VAULT_KDF;
    await Vault.create(this.#o.vaultPath, address, req.password, kdf);
    this.#o.store.addKeystore(
      { name: req.name, path, address, forkOnly: req.forkOnly ?? false },
      true,
    );
    if (!this.#o.store.getPolicy()) this.#o.store.setPolicy(defaultPolicy(this.#o.profiles()));
    return { address };
  }

  /** Open the vault with the owner password. Sealed → Locked; a no-op check when already open. */
  async login(password: string): Promise<void> {
    if (this.#vault) {
      if (!(await this.#vault.checkPassword(password)))
        throw new AppError("WrongPassword", "wrong password");
      return;
    }
    this.keystore();
    this.#vault = await Vault.open(this.#o.vaultPath, password);
    this.#emit();
  }

  /** Confirm the owner password, for loosening changes. */
  async checkPassword(password: string): Promise<void> {
    if (!(await this.vault().checkPassword(password)))
      throw new AppError("WrongPassword", "wrong password");
  }

  /** Decrypt the active keystore into the signer. Auto-locks after `minutes`, if given. */
  async unlock(password: string, minutes: number | null): Promise<void> {
    const vault = this.vault();
    const ks = this.keystore();
    const key = await decryptKeystore(ks, password);
    if (key.address !== ks.address || key.address !== vault.owner) {
      throw new AppError(
        "Forbidden",
        "the keystore does not match the account the vault is bound to",
      );
    }
    this.#signer = new Signer(key.privateKey);
    this.#clearTimer();
    if (minutes !== null) {
      const ms = minutes * 60_000;
      this.#unlockedUntil = (this.#o.now ?? Date.now)() + ms;
      this.#lockTimer = setTimeout(() => {
        this.lock();
        this.#o.onAutoLock?.();
      }, ms);
      this.#lockTimer.unref?.();
    }
    this.#emit();
  }

  /** Drop the key. Unlocked → Locked; harmless in any other state. */
  lock(): void {
    const was = this.state;
    this.#signer = null;
    this.#clearTimer();
    if (was === "unlocked") this.#emit();
  }

  /** Daemon stop: drop the key and close the vault. */
  seal(): void {
    this.#signer = null;
    this.#vault = null;
    this.#clearTimer();
    this.#emit();
  }

  #clearTimer(): void {
    if (this.#lockTimer) clearTimeout(this.#lockTimer);
    this.#lockTimer = null;
    this.#unlockedUntil = null;
  }

  /**
   * Sign one transaction for a profile. Refuses while locked, and refuses to pair a fork-only
   * keystore with a real chain or a normal keystore with a fork (Property 10).
   */
  async signTransaction(profile: ChainProfile, tx: TransactionSerializable): Promise<Hex> {
    if (!this.#signer) throw new AppError("Locked", "the wallet is locked");
    assertForkPairing(this.keystore().forkOnly, profile);
    if (tx.chainId !== profile.chainId) {
      throw new AppError(
        "ChainIdMismatch",
        `transaction chain ${tx.chainId} is not profile chain ${profile.chainId}`,
      );
    }
    return this.#signer.signTransaction(tx);
  }

  signerAddress(): Address | null {
    return this.#signer?.address ?? null;
  }
}

/** A fork of mainnet keeps chain ID 1, so keys must never cross between forks and real chains. */
export function assertForkPairing(keystoreForkOnly: boolean, profile: ChainProfile): void {
  if (keystoreForkOnly && !profile.fork) {
    throw new AppError("Forbidden", `a fork-only keystore cannot sign on ${profile.name}`);
  }
  if (!keystoreForkOnly && profile.fork) {
    throw new AppError("Forbidden", `only a fork-only keystore can sign on ${profile.name}`);
  }
}
