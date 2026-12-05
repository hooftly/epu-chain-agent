import { describe, expect, test } from "bun:test";
import { quotedBy, routeText } from "../src/format.ts";

describe("quotedBy", () => {
  test("names the direct route, and the Trading API for older actions without a source", () => {
    expect(quotedBy("direct")).toContain("Uniswap v3 pools onchain");
    expect(quotedBy("tradingApi")).toBe("Uniswap Trading API");
    expect(quotedBy(undefined)).toBe("Uniswap Trading API");
  });
});

describe("routeText", () => {
  test("splits a route and names each part's pools and fees", () => {
    expect(
      routeText(
        "[v2] 35.00% = 0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc, [v3] 65.00% = [0.05%] 0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640",
      ),
    ).toBe("35% through one Uniswap v2 pool · 65% through one Uniswap v3 pool (0.05% fee)");
  });

  test("ignores v4 tick spacing and hooks, and counts hops", () => {
    expect(
      routeText(
        "[v4] 100.00% = [0.05%] [10] [0x0000000000000000000000000000000000000000] 0x4f88f7c99022eace4740c6898f59ce6a2e798a1e64ce54589720b7153eb224a7",
      ),
    ).toBe("100% through one Uniswap v4 pool (0.05% fee)");
    expect(
      routeText(
        "[v3] 100.00% = [0.05%] 0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640 [0.3%] 0x4e68Ccd3E89f51C3074ca5072bbAC773960dFa36",
      ),
    ).toBe("100% through 2 Uniswap v3 pools (0.05%, 0.3% fees)");
  });

  test("returns anything it does not recognise unchanged", () => {
    expect(routeText("some new format")).toBe("some new format");
    expect(routeText("[v3] 100.00% = [0.05%] 0x88e6, mystery")).toBe(
      "[v3] 100.00% = [0.05%] 0x88e6, mystery",
    );
  });
});
