import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ChainProfile, isAppError, type TxRequest } from "@epu-chain/shared";
import { encodeFunctionData, maxUint256 } from "viem";
import { ERC20_APPROVE_ABI, ERC20_TRANSFER_ABI, WETH_ABI } from "../src/abis.ts";
import { decodeContractCall, decodeStep, routerCommandNames } from "../src/decode.ts";
import { parseQuote, TradingApi } from "../src/trading-api.ts";

const root = join(import.meta.dir, "..", "..", "..");
const mainnet = ChainProfile.parse(
  JSON.parse(readFileSync(join(root, "chains", "mainnet.json"), "utf8")),
);
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "trading-api", `${name}.json`), "utf8"),
  );

const SWAPPER = "0x8EB8a3b98659Cce290402893d0123abb75E3ab28" as const;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as const;

/** Parse a fixture's swap response the way the client does. */
async function swapTx(name: string): Promise<TxRequest> {
  const f = fixture(name);
  const api = new TradingApi({
    apiKey: "k",
    fetch: async () => new Response(JSON.stringify(f.response), { status: 200 }),
  });
  return api.swap({ quote: parseQuote(fixture("quote-eth-usdc").response) });
}

function expectUnknown(tx: TxRequest) {
  try {
    decodeStep(mainnet, tx);
    throw new Error("expected UnknownCall");
  } catch (e) {
    expect(isAppError(e, "UnknownCall")).toBe(true);
  }
}

describe("decodeStep on recorded Trading API calldata", () => {
  test("the Permit2 approval from check_approval", async () => {
    const f = fixture("check-approval-usdc");
    const api = new TradingApi({
      apiKey: "k",
      fetch: async () => new Response(JSON.stringify(f.response), { status: 200 }),
    });
    const { approval } = await api.checkApproval({
      walletAddress: SWAPPER,
      token: USDC,
      amount: 1n,
      chainId: 1,
    });
    expect(decodeStep(mainnet, approval as TxRequest)).toEqual({
      kind: "erc20Approve",
      token: USDC,
      spender: mainnet.uniswap.permit2,
      amount: maxUint256,
    });
  });

  test("the onchain Permit2.approve from a quote is exact and for the router", () => {
    const q = parseQuote(fixture("quote-usdc-eth").response);
    const step = decodeStep(mainnet, q.permitTransaction as TxRequest);
    expect(step).toMatchObject({
      kind: "permit2Approve",
      token: USDC,
      spender: mainnet.uniswap.universalRouter.address,
      amount: 25_000_000n,
    });
  });

  test("swap calls decode to a router execute about 30 minutes ahead (Property 8)", async () => {
    for (const name of ["swap-eth-usdc", "swap-usdc-eth"]) {
      const tx = await swapTx(name);
      const step = decodeStep(mainnet, tx);
      expect(step.kind).toBe("routerExecute");
      if (step.kind !== "routerExecute") continue;
      expect(step.router).toBe(mainnet.uniswap.universalRouter.address);
      // The probe asked for now + 600 s; the API ignores that and encodes about now + 1800 s.
      const requestedAt = BigInt(fixture(name).request.deadline) - 600n;
      expect(step.deadline - requestedAt).toBeGreaterThanOrEqual(1_700n);
      expect(step.deadline - requestedAt).toBeLessThanOrEqual(1_900n);
      expect(step.value).toBe(tx.value);
      expect(routerCommandNames(step.commands).every((n) => !n.startsWith("UNKNOWN"))).toBe(true);
    }
  });
});

describe("decodeStep on WETH", () => {
  const base = { to: mainnet.wrappedNative, from: SWAPPER, chainId: 1 } as const;

  test("deposit is a wrap of the sent value", () => {
    const data = encodeFunctionData({ abi: WETH_ABI, functionName: "deposit" });
    expect(decodeStep(mainnet, { ...base, data, value: 5n })).toEqual({ kind: "wrap", amount: 5n });
  });

  test("withdraw is an unwrap and carries no value", () => {
    const data = encodeFunctionData({ abi: WETH_ABI, functionName: "withdraw", args: [7n] });
    expect(decodeStep(mainnet, { ...base, data, value: 0n })).toEqual({
      kind: "unwrap",
      amount: 7n,
    });
    expectUnknown({ ...base, data, value: 1n });
  });
});

describe("decodeStep refuses anything else", () => {
  const approve = encodeFunctionData({
    abi: ERC20_APPROVE_ABI,
    functionName: "approve",
    args: [SWAPPER, 1n],
  });

  test("an approve with value", () => {
    expectUnknown({ to: USDC, from: SWAPPER, chainId: 1, data: approve, value: 1n });
  });

  test("an unknown selector", () => {
    expectUnknown({ to: USDC, from: SWAPPER, chainId: 1, data: "0x12345678", value: 0n });
  });

  test("a transfer selector without its arguments, or with value", () => {
    expectUnknown({ to: USDC, from: SWAPPER, chainId: 1, data: "0xa9059cbb", value: 0n });
    const transfer = encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: "transfer",
      args: [SWAPPER, 1n],
    });
    expectUnknown({ to: USDC, from: SWAPPER, chainId: 1, data: transfer, value: 1n });
  });

  test("an empty call that moves nothing", () => {
    expectUnknown({ to: SWAPPER, from: SWAPPER, chainId: 1, data: "0x", value: 0n });
  });

  test("an approve sent to the router or Permit2", () => {
    expectUnknown({
      to: mainnet.uniswap.universalRouter.address,
      from: SWAPPER,
      chainId: 1,
      data: approve,
      value: 0n,
    });
    expectUnknown({
      to: mainnet.uniswap.permit2,
      from: SWAPPER,
      chainId: 1,
      data: approve,
      value: 0n,
    });
  });

  test("execute without a deadline", () => {
    const data = encodeFunctionData({
      abi: [
        {
          type: "function",
          name: "execute",
          stateMutability: "payable",
          inputs: [{ type: "bytes" }, { type: "bytes[]" }],
          outputs: [],
        },
      ],
      args: ["0x00", []],
    });
    expectUnknown({
      to: mainnet.uniswap.universalRouter.address,
      from: SWAPPER,
      chainId: 1,
      data,
      value: 0n,
    });
  });

  test("calldata with trailing bytes other than the Trading API's tag", async () => {
    const tx = await swapTx("swap-eth-usdc");
    expectUnknown({ ...tx, data: `${tx.data}00` });
    const untagged = tx.data.slice(0, -44);
    expect(decodeStep(mainnet, { ...tx, data: untagged as typeof tx.data }).kind).toBe(
      "routerExecute",
    );
    expectUnknown({ ...tx, data: `${untagged}deadbeef${"00".repeat(18)}` as typeof tx.data });
    expectUnknown({ to: USDC, from: SWAPPER, chainId: 1, data: `${approve}ff`, value: 0n });
  });

  test("a transaction for another chain", () => {
    try {
      decodeStep(mainnet, { to: USDC, from: SWAPPER, chainId: 8453, data: approve, value: 0n });
      throw new Error("expected refusal");
    } catch (e) {
      expect(isAppError(e, "ChainIdMismatch")).toBe(true);
    }
  });
});

describe("routerCommandNames", () => {
  test("names commands and ignores the allow-revert flag", () => {
    expect(routerCommandNames("0x0b100c")).toEqual(["WRAP_ETH", "V4_SWAP", "UNWRAP_WETH"]);
    expect(routerCommandNames("0x80")).toEqual(["V3_SWAP_EXACT_IN"]);
    expect(routerCommandNames("0x3f")).toEqual(["UNKNOWN_0x3f"]);
  });
});

describe("transfers", () => {
  const FRIEND = "0x00000000000000000000000000000000000000f1";

  test("an ERC-20 transfer names the token, recipient and amount", () => {
    const data = encodeFunctionData({
      abi: ERC20_TRANSFER_ABI,
      functionName: "transfer",
      args: [FRIEND, 5_000_000n],
    });
    expect(decodeStep(mainnet, { to: USDC, from: SWAPPER, chainId: 1, data, value: 0n })).toEqual({
      kind: "erc20Transfer",
      token: USDC,
      to: "0x00000000000000000000000000000000000000f1",
      amount: 5_000_000n,
    });
  });

  test("empty calldata with value is a native transfer", () => {
    expect(
      decodeStep(mainnet, { to: FRIEND, from: SWAPPER, chainId: 1, data: "0x", value: 3n }),
    ).toEqual({
      kind: "nativeTransfer",
      to: "0x00000000000000000000000000000000000000f1",
      amount: 3n,
    });
  });
});

describe("decodeContractCall", () => {
  const TARGET = "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984";
  const delegate = encodeFunctionData({
    abi: [
      {
        type: "function",
        name: "delegate",
        stateMutability: "nonpayable",
        inputs: [{ type: "address", name: "delegatee" }],
        outputs: [],
      },
    ],
    args: [SWAPPER],
  });
  const tx: TxRequest = { to: TARGET, from: SWAPPER, chainId: 1, data: delegate, value: 0n };

  test("decodes the arguments from the signature given", () => {
    for (const sig of ["delegate(address)", "function delegate(address delegatee)"]) {
      expect(decodeContractCall(tx, sig)).toEqual({
        kind: "contractCall",
        to: TARGET,
        selector: "0x5c19a95c",
        signature: "delegate(address)",
        args: [SWAPPER],
        value: 0n,
      });
    }
  });

  test("without a signature it shows the selector only", () => {
    expect(decodeContractCall({ ...tx, value: 2n }, null)).toEqual({
      kind: "contractCall",
      to: TARGET,
      selector: "0x5c19a95c",
      signature: null,
      args: null,
      value: 2n,
    });
  });

  test("calldata that is not the signature's canonical encoding is refused", () => {
    for (const [data, sig] of [
      [delegate, "transfer(address,uint256)"],
      [`${delegate}00`, "delegate(address)"],
      [delegate, "not a signature"],
    ] as const) {
      try {
        decodeContractCall({ ...tx, data: data as TxRequest["data"] }, sig);
        throw new Error("expected UnknownCall");
      } catch (e) {
        expect(isAppError(e, "UnknownCall")).toBe(true);
      }
    }
  });
});
