import {
  type Address,
  type ChainProfile,
  NATIVE_TOKEN,
  type SimResult,
  type TxRequest,
} from "@epu-chain/shared";
import { decodeErrorResult, getAddress, type Hex, numberToHex, type PublicClient } from "viem";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
/** Permit2's Approval(address indexed owner, address indexed token, address indexed spender, uint160, uint48). */
const PERMIT2_APPROVAL = "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b";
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
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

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

/**
 * Simulate an action's steps in order, as one bundle on top of `latest`, and summarize what the
 * account gains and loses. Gas is excluded from the deltas.
 */
export async function simulateBundle(
  client: PublicClient,
  profile: ChainProfile,
  from: Address,
  steps: TxRequest[],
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
  const add = (token: string, amount: bigint) => {
    const key = getAddress(token);
    deltas.set(key, (deltas.get(key) ?? 0n) + amount);
  };
  const foreign: { token: Address; spender: Address }[] = [];
  const router = profile.uniswap.universalRouter.address;
  const permit2 = profile.uniswap.permit2;

  for (const call of calls) {
    if (call.status !== "0x1") continue;
    for (const log of call.logs) {
      const [topic0, t1, t2, t3] = log.topics;
      const amount = log.data && log.data !== "0x" ? BigInt(log.data.slice(0, 66)) : 0n;
      if (topic0 === TRANSFER && log.topics.length === 3) {
        const token = eq(log.address, NATIVE_LOG_ADDRESS) ? NATIVE_TOKEN : log.address;
        if (eq(topicAddress(t1), from)) add(token, -amount);
        if (eq(topicAddress(t2), from)) add(token, amount);
      } else if (
        eq(log.address, profile.wrappedNative) &&
        topic0 === DEPOSIT &&
        eq(topicAddress(t1), from)
      ) {
        add(profile.wrappedNative, amount);
      } else if (
        eq(log.address, profile.wrappedNative) &&
        topic0 === WITHDRAWAL &&
        eq(topicAddress(t1), from)
      ) {
        add(profile.wrappedNative, -amount);
      } else if (topic0 === APPROVAL && log.topics.length === 3 && eq(topicAddress(t1), from)) {
        const spender = topicAddress(t2);
        if (!eq(spender, permit2)) foreign.push({ token: getAddress(log.address), spender });
      } else if (
        topic0 === PERMIT2_APPROVAL &&
        eq(log.address, permit2) &&
        eq(topicAddress(t1), from)
      ) {
        const spender = topicAddress(t3);
        if (!eq(spender, router)) foreign.push({ token: topicAddress(t2), spender });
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
    foreignApprovals: foreign,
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
