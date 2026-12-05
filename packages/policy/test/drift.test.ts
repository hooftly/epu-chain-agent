import { describe, expect, test } from "bun:test";
import type { SimResult } from "@epu-chain/shared";
import fc from "fast-check";
import { worseThanApproved } from "../src/drift.ts";

const ETH = "0x0000000000000000000000000000000000000000";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const NFT = "0x00000000000000000000000000000000000000c1" as const;

const sim = (deltas: Record<string, bigint>, extra: Partial<SimResult> = {}): SimResult => ({
  ok: true,
  blockNumber: 1n,
  gasUsed: [],
  deltas,
  foreignApprovals: [],
  nftTransfers: [],
  stepDeltas: [],
  ...extra,
});

describe("worseThanApproved", () => {
  const approved = sim({ [ETH]: -1_000n, [USDC]: 2_000n });

  test("the same changes, or better ones, pass", () => {
    expect(worseThanApproved(approved, approved, 0)).toBeNull();
    expect(worseThanApproved(approved, sim({ [ETH]: -900n, [USDC]: 2_100n }), 0)).toBeNull();
    // Keys compare without case.
    expect(
      worseThanApproved(approved, sim({ [ETH]: -1_000n, [USDC.toLowerCase()]: 2_000n }), 0),
    ).toBeNull();
  });

  test("more leaving, less arriving or a new outflow is refused beyond the tolerance", () => {
    expect(worseThanApproved(approved, sim({ [ETH]: -1_001n, [USDC]: 2_000n }), 0)).toContain(
      "larger amount",
    );
    expect(worseThanApproved(approved, sim({ [ETH]: -1_000n, [USDC]: 1_999n }), 0)).toContain(
      "less of",
    );
    expect(worseThanApproved(approved, sim({ [ETH]: -1_000n, [USDC]: -1n }), 1_000)).toContain(
      "larger amount",
    );
    expect(
      worseThanApproved(
        approved,
        sim({ [ETH]: -1_000n, [USDC]: 2_000n, "0x00000000000000000000000000000000000000d1": -1n }),
        0,
      ),
    ).toContain("larger amount");
    // Within 1%: 10 more out of 1,000, and 20 less of 2,000.
    expect(worseThanApproved(approved, sim({ [ETH]: -1_010n, [USDC]: 1_980n }), 100)).toBeNull();
    expect(
      worseThanApproved(approved, sim({ [ETH]: -1_011n, [USDC]: 2_000n }), 100),
    ).not.toBeNull();
  });

  test("an NFT that was not approved to leave is refused", () => {
    const out = { contract: NFT, tokenId: 7n, direction: "out" as const };
    expect(
      worseThanApproved(approved, sim(approved.deltas, { nftTransfers: [out] }), 10_000),
    ).toContain("NFT 7");
    const both = sim(approved.deltas, { nftTransfers: [out] });
    expect(worseThanApproved(both, both, 0)).toBeNull();
    // ERC-1155: more of the same token leaving is worse.
    const three = sim(approved.deltas, { nftTransfers: [{ ...out, amount: 3n }] });
    const four = sim(approved.deltas, { nftTransfers: [{ ...out, amount: 4n }] });
    expect(worseThanApproved(three, three, 0)).toBeNull();
    expect(worseThanApproved(four, three, 0)).toBeNull();
    expect(worseThanApproved(three, four, 0)).toContain("NFT 7");
  });

  test("whatever changes, an outflow never grows past the tolerance", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: 10n ** 30n }),
        fc.bigInt({ min: 1n, max: 10n ** 30n }),
        fc.integer({ min: 0, max: 10_000 }),
        (was, is, bps) => {
          const r = worseThanApproved(sim({ [ETH]: -was }), sim({ [ETH]: -is }), bps);
          expect(r === null).toBe(is <= was + (was * BigInt(bps)) / 10_000n);
        },
      ),
    );
  });
});
