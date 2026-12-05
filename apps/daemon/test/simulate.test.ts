import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Address, ChainProfile, type TxRequest } from "@epu-chain/shared";
import { encodeAbiParameters, type PublicClient, pad, toHex } from "viem";
import { simulateBundle } from "../src/actions/simulate.ts";

const mainnet = ChainProfile.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, "..", "..", "..", "chains", "mainnet.json"), "utf8"),
  ),
);
const ME = "0x00000000000000000000000000000000000000a1" as Address;
const OTHER = "0x00000000000000000000000000000000000000b2" as Address;
const NFT = "0x00000000000000000000000000000000000000c3" as Address;
const TOKEN = "0x00000000000000000000000000000000000000d4" as Address;

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const APPROVAL_FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";

const topic = (a: Address) => pad(a, { size: 32 });
const word = (n: bigint) => toHex(n, { size: 32 });
type Log = { address: string; topics: string[]; data: string };

/** A client whose eth_simulateV1 returns one successful call with these logs. */
const clientWith = (logs: Log[]) =>
  ({
    getBlockNumber: async () => 100n,
    request: async () => [{ calls: [{ status: "0x1", gasUsed: "0x5208", logs }] }],
  }) as unknown as PublicClient;

const step: TxRequest = { to: TOKEN, from: ME, data: "0x", value: 0n, chainId: 1 };
const run = (logs: Log[], spenders = { erc20: [], permit2: [] }) =>
  simulateBundle(clientWith(logs), mainnet, ME, [step], spenders);

describe("simulateBundle", () => {
  test("ERC-20 transfers become balance changes", async () => {
    const r = await run([
      { address: TOKEN, topics: [TRANSFER, topic(ME), topic(OTHER)], data: word(5n) },
      { address: TOKEN, topics: [TRANSFER, topic(OTHER), topic(ME)], data: word(2n) },
    ]);
    expect(r.ok).toBe(true);
    expect(r.deltas).toEqual({ "0x00000000000000000000000000000000000000D4": -3n });
    expect(r.nftTransfers).toEqual([]);
  });

  test("each step's own balance changes are kept beside the net ones", async () => {
    const TWO = "0x00000000000000000000000000000000000000e5" as Address;
    const client = {
      getBlockNumber: async () => 100n,
      request: async () => [
        {
          calls: [
            {
              status: "0x1",
              gasUsed: "0x5208",
              logs: [
                { address: TOKEN, topics: [TRANSFER, topic(OTHER), topic(ME)], data: word(7n) },
              ],
            },
            { status: "0x1", gasUsed: "0x5208", logs: [] },
            {
              status: "0x1",
              gasUsed: "0x5208",
              logs: [
                { address: TOKEN, topics: [TRANSFER, topic(ME), topic(OTHER)], data: word(4n) },
                { address: TWO, topics: [TRANSFER, topic(OTHER), topic(ME)], data: word(9n) },
              ],
            },
          ],
        },
      ],
    } as unknown as PublicClient;
    const r = await simulateBundle(client, mainnet, ME, [step, step, step], {
      erc20: [],
      permit2: [],
    });
    const [token, two] = [
      "0x00000000000000000000000000000000000000D4",
      "0x00000000000000000000000000000000000000E5",
    ];
    expect(r.deltas).toEqual({ [token]: 3n, [two]: 9n });
    expect(r.stepDeltas).toEqual([{ [token]: 7n }, {}, { [token]: -4n, [two]: 9n }]);
  });

  test("ERC-721 and ERC-1155 transfers are listed, with ERC-1155 amounts", async () => {
    const batch = encodeAbiParameters(
      [{ type: "uint256[]" }, { type: "uint256[]" }],
      [
        [1n, 2n, 3n],
        [4n, 0n, 6n],
      ],
    );
    const r = await run([
      { address: NFT, topics: [TRANSFER, topic(ME), topic(OTHER), word(9n)], data: "0x" },
      {
        address: NFT,
        topics: [TRANSFER_SINGLE, topic(OTHER), topic(OTHER), topic(ME)],
        data: encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }], [7n, 2n]),
      },
      {
        address: NFT,
        topics: [TRANSFER_BATCH, topic(OTHER), topic(ME), topic(OTHER)],
        data: batch,
      },
    ]);
    const nft = "0x00000000000000000000000000000000000000C3";
    expect(r.nftTransfers).toEqual([
      { contract: nft, tokenId: 9n, direction: "out" },
      { contract: nft, tokenId: 7n, direction: "in", amount: 2n },
      { contract: nft, tokenId: 1n, direction: "out", amount: 4n },
      { contract: nft, tokenId: 3n, direction: "out", amount: 6n },
    ]);
    expect(r.deltas).toEqual({});
  });

  test("approvals: zero is a revoke, anything else to an unexpected spender is foreign", async () => {
    const r = await run([
      { address: TOKEN, topics: [APPROVAL, topic(ME), topic(OTHER)], data: word(0n) },
      { address: TOKEN, topics: [APPROVAL, topic(ME), topic(OTHER)], data: word(1n) },
      { address: NFT, topics: [APPROVAL_FOR_ALL, topic(ME), topic(OTHER)], data: word(1n) },
      { address: NFT, topics: [APPROVAL_FOR_ALL, topic(ME), topic(OTHER)], data: word(0n) },
      // An ERC-721 approval of one token, and one that clears it.
      { address: NFT, topics: [APPROVAL, topic(ME), topic(OTHER), word(9n)], data: "0x" },
      {
        address: NFT,
        topics: [
          APPROVAL,
          topic(ME),
          topic("0x0000000000000000000000000000000000000000"),
          word(9n),
        ],
        data: "0x",
      },
      // Someone else's approval is not the account's concern.
      { address: TOKEN, topics: [APPROVAL, topic(OTHER), topic(ME)], data: word(1n) },
    ]);
    const spender = "0x00000000000000000000000000000000000000b2";
    expect(r.foreignApprovals).toEqual([
      { token: "0x00000000000000000000000000000000000000D4", spender },
      { token: "0x00000000000000000000000000000000000000C3", spender },
      { token: "0x00000000000000000000000000000000000000C3", spender },
    ]);
  });

  test("an expected spender is not foreign", async () => {
    const r = await run(
      [{ address: TOKEN, topics: [APPROVAL, topic(ME), topic(OTHER)], data: word(1n) }],
      { erc20: [OTHER], permit2: [] } as never,
    );
    expect(r.foreignApprovals).toEqual([]);
  });
});
