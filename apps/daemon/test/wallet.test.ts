import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfiles, REPO_CHAINS_DIR } from "@epu-chain/chain";
import { type ChainProfile, isAppError } from "@epu-chain/shared";
import { parseTransaction, recoverTransactionAddress } from "viem";
import { Wallet } from "../src/owner/wallet.ts";
import { Store } from "../src/store/db.ts";

const PASSWORD = "owner password";
const profiles = await loadProfiles([REPO_CHAINS_DIR]);
const mainnet = profiles.get("mainnet") as ChainProfile;
const fork = profiles.get("mainnet-fork") as ChainProfile;
const tx = {
  chainId: 1,
  to: mainnet.wrappedNative,
  value: 1n,
  nonce: 0,
  gas: 21_000n,
  maxFeePerGas: 1n,
  maxPriorityFeePerGas: 1n,
  type: "eip1559",
} as const;

let dir: string;
let store: Store;
let wallet: Wallet;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "epu-chain-wallet-"));
  store = Store.open(":memory:");
  wallet = new Wallet({
    store,
    vaultPath: join(dir, "vault.json"),
    keystoreDir: join(dir, "keystores"),
    profiles: () => [...profiles.values()],
    scryptN: 1 << 10,
  });
});
afterEach(async () => {
  wallet.seal();
  await rm(dir, { recursive: true, force: true });
});

async function expectCode(p: Promise<unknown>, code: Parameters<typeof isAppError>[1]) {
  const err = await p.then(
    () => undefined,
    (e) => e,
  );
  expect(isAppError(err, code)).toBe(true);
}

describe("setup", () => {
  test("creates the keystore, the vault and the default policy, once", async () => {
    expect(wallet.needsSetup()).toBe(true);
    const { address } = await wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    expect(wallet.account()).toBe(address);
    expect(store.getPolicy()?.approvalMode).toBe("ask");
    expect(wallet.state).toBe("sealed");
    await expectCode(
      wallet.setup({ mode: "create", name: "again", password: PASSWORD }),
      "Forbidden",
    );
  });

  test("refuses an empty password", async () => {
    await expectCode(
      wallet.setup({ mode: "create", name: "owner", password: "" }),
      "EmptyPassword",
    );
    expect(wallet.needsSetup()).toBe(true);
  });

  test("adopts an existing Foundry keystore after checking its password", async () => {
    const { createKeystore } = await import("@epu-chain/chain");
    const ref = await createKeystore("mine", PASSWORD, {
      dir: join(dir, "keystores"),
      scryptN: 1 << 10,
    });
    await expectCode(
      wallet.setup({ mode: "adopt", name: "mine", password: "wrong" }),
      "WrongPassword",
    );
    expect((await wallet.setup({ mode: "adopt", name: "mine", password: PASSWORD })).address).toBe(
      ref.address as `0x${string}`,
    );
  });
});

describe("state machine", () => {
  beforeEach(async () => {
    await wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
  });

  test("Sealed → Locked → Unlocked → Locked", async () => {
    const seen: string[] = [];
    wallet.onChange((s) => seen.push(s));
    expect(() => wallet.vault()).toThrow();
    await expectCode(wallet.login("wrong"), "WrongPassword");
    expect(wallet.state).toBe("sealed");
    await wallet.login(PASSWORD);
    expect(wallet.state).toBe("locked");
    await expectCode(wallet.unlock("wrong", null), "WrongPassword");
    await wallet.unlock(PASSWORD, null);
    expect(wallet.state).toBe("unlocked");
    expect(wallet.signerAddress()).toBe(wallet.account());
    wallet.lock();
    expect(wallet.state).toBe("locked");
    expect(seen).toEqual(["locked", "unlocked", "locked"]);
  });

  test("unlock needs the vault open first", async () => {
    await expectCode(wallet.unlock(PASSWORD, null), "Sealed");
  });

  test("auto-lock drops the key after the given minutes", async () => {
    await wallet.login(PASSWORD);
    await wallet.unlock(PASSWORD, 0.001);
    expect(wallet.state).toBe("unlocked");
    await Bun.sleep(150);
    expect(wallet.state).toBe("locked");
  });

  test("checkPassword confirms loosening changes", async () => {
    await wallet.login(PASSWORD);
    await wallet.checkPassword(PASSWORD);
    await expectCode(wallet.checkPassword("nope"), "WrongPassword");
  });
});

describe("signing", () => {
  test("refuses while locked, signs when unlocked", async () => {
    await wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await wallet.login(PASSWORD);
    await expectCode(wallet.signTransaction(mainnet, tx), "Locked");
    await wallet.unlock(PASSWORD, null);
    const raw = await wallet.signTransaction(mainnet, tx);
    expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(
      wallet.account() as `0x${string}`,
    );
    expect(parseTransaction(raw).chainId).toBe(1);
  });

  test("refuses a transaction for another chain", async () => {
    await wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await wallet.login(PASSWORD);
    await wallet.unlock(PASSWORD, null);
    await expectCode(wallet.signTransaction(mainnet, { ...tx, chainId: 8453 }), "ChainIdMismatch");
  });

  test("Property 10: keys never cross between forks and real chains", async () => {
    for (const forkOnly of [true, false]) {
      const w = new Wallet({
        store: Store.open(":memory:"),
        vaultPath: join(dir, `vault-${forkOnly}.json`),
        keystoreDir: join(dir, `ks-${forkOnly}`),
        profiles: () => [...profiles.values()],
        scryptN: 1 << 10,
      });
      await w.setup({ mode: "create", name: "k", password: PASSWORD, forkOnly });
      await w.login(PASSWORD);
      await w.unlock(PASSWORD, null);
      await expectCode(w.signTransaction(forkOnly ? mainnet : fork, tx), "Forbidden");
      expect(typeof (await w.signTransaction(forkOnly ? fork : mainnet, tx))).toBe("string");
      w.seal();
    }
  });
});
