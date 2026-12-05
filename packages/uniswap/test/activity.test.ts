import { describe, expect, test } from "bun:test";
import { inChunks, sumSwaps, v3LpFee } from "../src/activity.ts";

describe("sumSwaps", () => {
  test("adds each token's amounts either way, and weights them by each swap's fees", () => {
    const s = sumSwaps([
      { amount0: 1_000_000n, amount1: -2_000n, fee: 3500, lpFee: 3000 },
      { amount0: -500_000n, amount1: 1_000n, fee: 500, lpFee: 375 },
    ]);
    expect(s).toEqual({
      swaps: 2,
      volume0: 1_500_000n,
      volume1: 3_000n,
      // What traders paid, protocol fee included...
      feeVolume0: 3_500n + 250n,
      feeVolume1: 7n + 0n,
      // ...and what liquidity providers kept.
      lpFeeVolume0: 3_000n + 187n,
      lpFeeVolume1: 6n + 0n,
    });
  });

  test("no swaps is nothing", () => {
    expect(sumSwaps([])).toEqual({
      swaps: 0,
      volume0: 0n,
      volume1: 0n,
      feeVolume0: 0n,
      feeVolume1: 0n,
      lpFeeVolume0: 0n,
      lpFeeVolume1: 0n,
    });
  });
});

describe("v3LpFee", () => {
  test("the protocol takes fee / divisor of the input token's fee, when its divisor is set", () => {
    // 0x44: a quarter of the fee either way, as on mainnet's ETH/USDC 0.05% pool.
    expect(v3LpFee(500, 0x44, true)).toBe(375);
    expect(v3LpFee(500, 0x44, false)).toBe(375);
    // Low four bits for token0 in, high four for token1 in.
    expect(v3LpFee(3000, 0x60, true)).toBe(3000);
    expect(v3LpFee(3000, 0x60, false)).toBe(2500);
    expect(v3LpFee(100, 0, true)).toBe(100);
  });
});

describe("inChunks", () => {
  test("covers the range once, without gaps or overlaps", async () => {
    const seen: [bigint, bigint][] = [];
    const out = await inChunks(
      async (from, to) => {
        seen.push([from, to]);
        return [Number(to - from + 1n)];
      },
      100n,
      5_099n,
      2_000n,
    );
    expect(seen).toEqual([
      [100n, 2_099n],
      [2_100n, 4_099n],
      [4_100n, 5_099n],
    ]);
    expect(out.reduce((a, b) => a + b, 0)).toBe(5_000);
  });

  test("asks for smaller pieces when a provider refuses, and keeps them small", async () => {
    const seen: bigint[] = [];
    const out = await inChunks(
      async (from, to) => {
        if (to - from + 1n > 500n) throw new Error("block range too large");
        seen.push(to - from + 1n);
        return [to - from + 1n];
      },
      0n,
      1_999n,
      2_000n,
    );
    expect(out.reduce((a, b) => a + b, 0n)).toBe(2_000n);
    expect(seen.every((n) => n <= 500n)).toBe(true);
  });

  test("gives up below the smallest piece", async () => {
    await expect(
      inChunks(
        async () => {
          throw new Error("down");
        },
        0n,
        10n,
        100n,
        25n,
      ),
    ).rejects.toThrow("down");
  });
});
