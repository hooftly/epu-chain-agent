import {
  type Address,
  type ChainProfile,
  NATIVE_TOKEN,
  type SimResult,
  sameAddress,
  type TxRequest,
} from "@epu-chain/shared";
import { TRANSFER_TOPIC } from "@epu-chain/uniswap";
import {
  decodeAbiParameters,
  decodeErrorResult,
  getAddress,
  type Hex,
  numberToHex,
  type PublicClient,
} from "viem";

const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
/** Permit2's Approval(address indexed owner, address indexed token, address indexed spender, uint160, uint48). */
const PERMIT2_APPROVAL = "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b";
/** ApprovalForAll(address indexed owner, address indexed operator, bool approved). */
const APPROVAL_FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
/** ERC-1155 TransferSingle(operator, from, to, id, value) and TransferBatch(operator, from, to, ids, values). */
const TRANSFER_SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62";
const TRANSFER_BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
const DEPOSIT = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const WITHDRAWAL = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
/** eth_simulateV1 reports native transfers as Transfer logs from this address. */
const NATIVE_LOG_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

interface SimLog {
  address: string;
  topics: string[];
  data: string;
}
interface SimCall {
  status: string;
  gasUsed: string;
  logs: SimLog[];
  returnData?: string;
  error?: { message?: string; data?: string };
}

const topicAddress = (t: string | undefined) => getAddress(`0x${(t ?? "").slice(26)}`);

function revertReason(call: SimCall): string {
  const data = (call.error?.data ?? call.returnData ?? "0x") as Hex;
  if (data.length > 2) {
    try {
      const decoded = decodeErrorResult({ data });
      const args = decoded.args?.map(String).join(", ") ?? "";
      return `${decoded.errorName}(${args})`;
    } catch {
      return `reverted with data ${data.slice(0, 10)}`;
    }
  }
  return call.error?.message ?? "reverted";
}

/** The spenders an action may approve; any other approval from the account is foreign. */
export interface ExpectedSpenders {
  /** Spenders an ERC-20 `approve` may name. Default: Permit2. */
  erc20?: Address[];
  /** Spenders a `Permit2.approve` may name. Default: the pinned router. */
  permit2?: Address[];
}

/**
 * Simulate an action's steps in order, as one bundle on top of `latest`, and summarize what the
 * account gains and loses. Gas is excluded from the deltas. An approval of zero is a revoke and
 * is never foreign; an NFT operator approval always is.
 */
export async function simulateBundle(
  client: PublicClient,
  profile: ChainProfile,
  from: Address,
  steps: TxRequest[],
  spenders: ExpectedSpenders = {},
): Promise<SimResult> {
  const blockNumber = await client.getBlockNumber();
  const result = (await client.request({
    method: "eth_simulateV1" as never,
    params: [
      {
        blockStateCalls: [
          {
            calls: steps.map((s) => ({
              from: s.from,
              to: s.to,
              data: s.data,
              value: numberToHex(s.value),
            })),
          },
        ],
        traceTransfers: true,
        validation: false,
      },
      numberToHex(blockNumber),
    ] as never,
  })) as { calls: SimCall[] }[];
  const calls = result[0]?.calls ?? [];

  const deltas = new Map<string, bigint>();
  const stepDeltas = calls.map(() => new Map<string, bigint>());
  let current = 0;
  const add = (token: string, amount: bigint) => {
    const key = getAddress(token);
    deltas.set(key, (deltas.get(key) ?? 0n) + amount);
    const step = stepDeltas[current] as Map<string, bigint>;
    step.set(key, (step.get(key) ?? 0n) + amount);
  };
  const foreign: { token: Address; spender: Address }[] = [];
  const nfts: SimResult["nftTransfers"] = [];
  const permit2 = profile.uniswap.permit2;
  const erc20Spenders = spenders.erc20 ?? [permit2];
  const permit2Spenders = spenders.permit2 ?? [profile.uniswap.universalRouter.address];
  const expected = (list: Address[], a: string) => list.some((x) => sameAddress(x, a));

  for (const [index, call] of calls.entries()) {
    current = index;
    if (call.status !== "0x1") continue;
    for (const log of call.logs) {
      const [topic0, t1, t2, t3] = log.topics;
      const amount = log.data && log.data !== "0x" ? BigInt(log.data.slice(0, 66)) : 0n;
      if (topic0 === TRANSFER_TOPIC && log.topics.length === 3) {
        const token = sameAddress(log.address, NATIVE_LOG_ADDRESS) ? NATIVE_TOKEN : log.address;
        if (sameAddress(topicAddress(t1), from)) add(token, -amount);
        if (sameAddress(topicAddress(t2), from)) add(token, amount);
      } else if (topic0 === TRANSFER_TOPIC && log.topics.length === 4) {
        // ERC-721: the token ID is the third indexed topic.
        const tokenId = BigInt(log.topics[3] as string);
        const contract = getAddress(log.address);
        if (sameAddress(topicAddress(t1), from)) nfts.push({ contract, tokenId, direction: "out" });
        if (sameAddress(topicAddress(t2), from)) nfts.push({ contract, tokenId, direction: "in" });
      } else if (
        (topic0 === TRANSFER_SINGLE || topic0 === TRANSFER_BATCH) &&
        log.topics.length === 4
      ) {
        // ERC-1155: from and to are the second and third indexed topics; ids and values in data.
        const contract = getAddress(log.address);
        const [ids, values] =
          topic0 === TRANSFER_SINGLE
            ? (() => {
                const [id, value] = decodeAbiParameters(
                  [{ type: "uint256" }, { type: "uint256" }],
                  log.data as Hex,
                );
                return [[id], [value]];
              })()
            : (decodeAbiParameters(
                [{ type: "uint256[]" }, { type: "uint256[]" }],
                log.data as Hex,
              ) as [readonly bigint[], readonly bigint[]]);
        for (const [i, tokenId] of ids.entries()) {
          const n = values[i] ?? 0n;
          if (n === 0n) continue;
          if (sameAddress(topicAddress(t2), from))
            nfts.push({ contract, tokenId, direction: "out", amount: n });
          if (sameAddress(topicAddress(t3), from))
            nfts.push({ contract, tokenId, direction: "in", amount: n });
        }
      } else if (
        sameAddress(log.address, profile.wrappedNative) &&
        topic0 === DEPOSIT &&
        sameAddress(topicAddress(t1), from)
      ) {
        add(profile.wrappedNative, amount);
      } else if (
        sameAddress(log.address, profile.wrappedNative) &&
        topic0 === WITHDRAWAL &&
        sameAddress(topicAddress(t1), from)
      ) {
        add(profile.wrappedNative, -amount);
      } else if (
        topic0 === APPROVAL &&
        log.topics.length === 3 &&
        sameAddress(topicAddress(t1), from)
      ) {
        const spender = topicAddress(t2);
        if (amount !== 0n && !expected(erc20Spenders, spender))
          foreign.push({ token: getAddress(log.address), spender });
      } else if (
        topic0 === APPROVAL &&
        log.topics.length === 4 &&
        sameAddress(topicAddress(t1), from)
      ) {
        // ERC-721 approve of one token: approving the zero address clears it.
        const spender = topicAddress(t2);
        if (!sameAddress(spender, NATIVE_TOKEN))
          foreign.push({ token: getAddress(log.address), spender });
      } else if (
        topic0 === APPROVAL_FOR_ALL &&
        sameAddress(topicAddress(t1), from) &&
        amount !== 0n
      ) {
        foreign.push({ token: getAddress(log.address), spender: topicAddress(t2) });
      } else if (
        topic0 === PERMIT2_APPROVAL &&
        sameAddress(log.address, permit2) &&
        sameAddress(topicAddress(t1), from)
      ) {
        // Permit2's Approval data is (uint160 amount, uint48 expiration).
        const spender = topicAddress(t3);
        if (amount !== 0n && !expected(permit2Spenders, spender))
          foreign.push({ token: topicAddress(t2), spender });
      }
    }
  }

  const failed = calls.findIndex((c) => c.status !== "0x1");
  const ok = calls.length === steps.length && failed === -1;
  return {
    ok,
    blockNumber,
    gasUsed: calls.map((c) => BigInt(c.gasUsed)),
    deltas: Object.fromEntries([...deltas].filter(([, v]) => v !== 0n)),
    stepDeltas: stepDeltas.map((m) => Object.fromEntries([...m].filter(([, v]) => v !== 0n))),
    foreignApprovals: foreign,
    nftTransfers: nfts,
    ...(ok
      ? {}
      : {
          revertReason:
            failed >= 0
              ? `step ${failed + 1}: ${revertReason(calls[failed] as SimCall)}`
              : "no result",
        }),
  };
}
