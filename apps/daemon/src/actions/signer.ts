import type { Address } from "@epu-chain/shared";
import type { Hex, TransactionSerializable } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/**
 * The only holder of a decrypted private key. It can report its address and sign a transaction;
 * it cannot sign messages or typed data, and it never exposes the key. Locking drops the instance.
 */
export class Signer {
  readonly #sign: (tx: TransactionSerializable) => Promise<Hex>;
  readonly address: Address;

  constructor(privateKey: Hex) {
    const account = privateKeyToAccount(privateKey);
    this.address = account.address;
    this.#sign = (tx) => account.signTransaction(tx);
  }

  signTransaction(tx: TransactionSerializable): Promise<Hex> {
    return this.#sign(tx);
  }
}
