import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile } from "@epu-chain/shared";
import { getAddress, type PublicClient } from "viem";
import { resolveToken } from "../src/actions/tokens.ts";

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
const UNLISTED = "0x00000000000000000000000000000000000000b0" as Address;

/** A client whose token answers the given symbol and decimals. */
const clientWith = (symbol: string, decimals: number) =>
  ({
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "symbol" ? symbol : decimals,
  }) as unknown as PublicClient;

describe("resolveToken", () => {
  test("reads an unlisted token's symbol and decimals", async () => {
    const t = await resolveToken(clientWith("ABC", 9), mainnet, UNLISTED);
    expect(t).toEqual({ address: getAddress(UNLISTED), symbol: "ABC", decimals: 9, name: "ABC" });
  });

  test("refuses a token that reports more than 36 decimals", async () => {
    await expect(resolveToken(clientWith("ABC", 77), mainnet, UNLISTED)).rejects.toThrow(
      "reports 77 decimals",
    );
  });

  test("a token that does not answer is not an ERC-20", async () => {
    const broken = {
      readContract: async () => {
        throw new Error("execution reverted");
      },
    } as unknown as PublicClient;
    await expect(resolveToken(broken, mainnet, UNLISTED)).rejects.toThrow(
      "does not look like an ERC-20",
    );
  });
});
