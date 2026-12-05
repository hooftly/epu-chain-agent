import { describe, expect, test } from "bun:test";
import { baseUrlFrom, pctText, quotedBy, routeText, sharePct, tokenAmount } from "../src/format.ts";

describe("baseUrlFrom", () => {
  test("adds the scheme and /v1 to a bare address, and keeps a path that is given", () => {
    expect(baseUrlFrom(" 127.0.0.1:11434 ")).toBe("http://127.0.0.1:11434/v1");
    expect(baseUrlFrom("http://localhost:1234/")).toBe("http://localhost:1234/v1");
    expect(baseUrlFrom("https://models.example/api/v1/")).toBe("https://models.example/api/v1");
    expect(baseUrlFrom("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1");
  });
  test("leaves text that is not an address for the daemon to refuse", () => {
    expect(baseUrlFrom("not a url")).toBe("not a url");
  });
});

describe("tokenAmount", () => {
  test("groups whole amounts and keeps at most four decimals", () => {
    expect(tokenAmount("5000")).toBe("5,000");
    expect(tokenAmount("1234.56789")).toBe("1,234.5679");
    expect(tokenAmount("10")).toBe("10");
    expect(tokenAmount("1.5")).toBe("1.5");
  });
  test("keeps four significant digits below one, and names dust", () => {
    expect(tokenAmount("0.05000000")).toBe("0.05");
    expect(tokenAmount("0.000123456")).toBe("0.0001235");
    expect(tokenAmount("0.000000001")).toBe("<0.000001");
    expect(tokenAmount("0")).toBe("0");
  });
  test("returns text it cannot read as it came", () => {
    expect(tokenAmount("n/a")).toBe("n/a");
  });
});

describe("share of the total", () => {
  test("is a percentage of a positive total", () => {
    expect(sharePct(25, 200)).toBe(12.5);
    expect(sharePct(200, 200)).toBe(100);
  });
  test("is null without a value or a positive total", () => {
    expect(sharePct(null, 200)).toBeNull();
    expect(sharePct(10, 0)).toBeNull();
    expect(sharePct(Number.NaN, 200)).toBeNull();
  });
  test("reads with exactly one decimal, and a sliver as under 0.1%", () => {
    expect(pctText(12.345)).toBe("12.3%");
    expect(pctText(8)).toBe("8.0%");
    expect(pctText(100)).toBe("100.0%");
    expect(pctText(0.06)).toBe("0.1%");
    expect(pctText(0.04)).toBe("<0.1%");
    expect(pctText(0)).toBe("0.0%");
  });
});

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
