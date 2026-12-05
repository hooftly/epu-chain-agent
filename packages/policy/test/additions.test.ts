import { describe, expect, test } from "bun:test";
import type { Address, PolicyAdditions } from "@epu-chain/shared";
import { needsAdditions, withAdditions } from "../src/additions.ts";
import { defaultPolicy, isTightening, samePolicy } from "../src/order.ts";
import { mainnet, ROUTER } from "./fixtures.ts";

const NONE: PolicyAdditions = { chains: [], contracts: [], tokens: [], recipients: [] };
const TOKEN = "0x00000000000000000000000000000000000000a1" as Address;
const FRIEND = "0x00000000000000000000000000000000000000f1" as Address;

describe("Policy additions", () => {
  const policy = {
    ...defaultPolicy([mainnet]),
    allowedChains: [],
    allowedContracts: { mainnet: [] },
  };

  test("an action needs additions only when one of the lists has an entry", () => {
    expect(needsAdditions(undefined)).toBe(false);
    expect(needsAdditions(NONE)).toBe(false);
    expect(needsAdditions({ ...NONE, tokens: [TOKEN] })).toBe(true);
  });

  test("adds the chain, contracts, tokens and recipients, each once, as a Loosening Change", () => {
    const next = withAdditions(
      policy,
      "mainnet",
      {
        chains: ["mainnet"],
        contracts: [ROUTER, ROUTER.toLowerCase() as Address],
        tokens: [TOKEN],
        recipients: [FRIEND],
      },
      "  Friend ",
    );
    expect(next.allowedChains).toEqual(["mainnet"]);
    expect(next.allowedContracts.mainnet).toEqual([ROUTER]);
    expect(next.allowedTokens.mainnet).toEqual([...(policy.allowedTokens.mainnet ?? []), TOKEN]);
    expect(next.recipients).toEqual([{ address: FRIEND, label: "Friend" }]);
    expect(isTightening(policy, next)).toBe(false);
    // Adding what is already listed changes nothing.
    const again = withAdditions(
      next,
      "mainnet",
      { chains: ["mainnet"], contracts: [ROUTER], tokens: [TOKEN], recipients: [FRIEND] },
      "Someone else",
    );
    expect(samePolicy(again, next)).toBe(true);
    expect(again.recipients).toEqual(next.recipients);
  });

  test("a recipient needs a name for the Address Book", () => {
    expect(() => withAdditions(policy, "mainnet", { ...NONE, recipients: [FRIEND] })).toThrow(
      "needs a name",
    );
    expect(() =>
      withAdditions(policy, "mainnet", { ...NONE, recipients: [FRIEND] }, "   "),
    ).toThrow("needs a name");
  });
});
