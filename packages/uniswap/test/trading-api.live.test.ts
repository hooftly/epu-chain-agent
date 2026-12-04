import { describe, expect, test } from "bun:test";
import type { Address } from "@epu-chain/shared";
import { TradingApi } from "../src/trading-api.ts";

// Runs only with a local key (never in CI): UNISWAP_API_KEY=... bun test trading-api.live
const key = process.env.UNISWAP_API_KEY;
const SWAPPER = "0x8EB8a3b98659Cce290402893d0123abb75E3ab28" as Address;
const ETH = "0x0000000000000000000000000000000000000000" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;

describe.skipIf(!key)("Trading API (live, mainnet)", () => {
  // Built lazily: a skipped describe still runs its body.
  let client: TradingApi | undefined;
  const api = () => {
    client ??= new TradingApi({ apiKey: key as string });
    return client;
  };

  test("ETH to USDC is classic with no permit step", async () => {
    const q = await api().quote({
      type: "EXACT_INPUT",
      amount: 10n ** 16n,
      tokenIn: ETH,
      tokenOut: USDC,
      chainId: 1,
      swapper: SWAPPER,
      slippageBps: 50,
    });
    expect(q.routing).toBe("CLASSIC");
    expect(q.permitTransaction).toBeNull();
    expect(q.amountOut > 0n).toBe(true);
    const tx = await api().swap({ quote: q });
    expect(tx.to).toBe("0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85");
  }, 30_000);

  test("USDC to ETH needs an onchain Permit2.approve and no typed data", async () => {
    const q = await api().quote({
      type: "EXACT_INPUT",
      amount: 25_000_000n,
      tokenIn: USDC,
      tokenOut: ETH,
      chainId: 1,
      swapper: SWAPPER,
      slippageBps: 50,
    });
    expect(q.permitTransaction?.to).toBe("0x000000000022D473030F116dDEE9F6B43aC78BA3");
    expect(q.permitTransaction?.data.slice(0, 10)).toBe("0x87517c45");
  }, 30_000);
});
