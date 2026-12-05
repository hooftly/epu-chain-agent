import { AppError, type ChainProfile, type DecodedStep, type TxRequest } from "@epu-chain/shared";
import { decodeFunctionData, encodeFunctionData, getAddress, type Hex, parseAbi } from "viem";
import { displayArgs, functionText, parseSignature } from "./signature.ts";

export const ERC20_APPROVE_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);
export const PERMIT2_APPROVE_ABI = parseAbi([
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
export const ROUTER_EXECUTE_ABI = parseAbi([
  "function execute(bytes commands, bytes[] inputs, uint256 deadline) payable",
]);
export const WETH_ABI = parseAbi(["function deposit() payable", "function withdraw(uint256 wad)"]);
export const ERC20_TRANSFER_ABI = parseAbi([
  "function transfer(address to, uint256 amount) returns (bool)",
]);

const SELECTOR = {
  erc20Approve: "0x095ea7b3",
  permit2Approve: "0x87517c45",
  routerExecute: "0x3593564c",
  deposit: "0xd0e30db0",
  withdraw: "0x2e1a7d4d",
  erc20Transfer: "0xa9059cbb",
} as const;

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function unknown(tx: TxRequest, why: string): AppError {
  return new AppError("UnknownCall", `refusing a call to ${tx.to}: ${why}`, {
    to: tx.to,
    selector: tx.data.slice(0, 10),
  });
}

/**
 * The Trading API appends a 22-byte attribution tag to router calldata: ASCII "unix", two bytes,
 * then the quote's 16-byte quoteId. The router's ABI decoder ignores it.
 */
const TRADING_API_SUFFIX = /^756e6978[0-9a-f]{36}$/i;

/**
 * Decode with viem, then require the calldata to be exactly the canonical encoding, optionally
 * followed by a suffix matching `suffix`.
 */
function strictDecode<const A extends readonly unknown[]>(abi: A, tx: TxRequest, suffix?: RegExp) {
  let decoded: ReturnType<typeof decodeFunctionData<A>>;
  try {
    decoded = decodeFunctionData({ abi: abi as never, data: tx.data }) as never;
  } catch {
    throw unknown(tx, "calldata does not decode");
  }
  const reencoded = encodeFunctionData({
    abi: abi as never,
    ...(decoded as object),
  } as never) as Hex;
  const canonical = eq(reencoded, tx.data);
  const tagged =
    suffix !== undefined &&
    tx.data.toLowerCase().startsWith(reencoded.toLowerCase()) &&
    suffix.test(tx.data.slice(reencoded.length));
  if (!canonical && !tagged) throw unknown(tx, "calldata is not canonically encoded");
  return decoded as { functionName: string; args: readonly unknown[] };
}

/**
 * Decode one transaction the App is about to sign. Only the calls a classic Uniswap swap, a wrap,
 * a send or a revoke needs are understood; anything else throws UnknownCall. A contract call is
 * decoded with `decodeContractCall` instead.
 */
export function decodeStep(profile: ChainProfile, tx: TxRequest): DecodedStep {
  if (tx.chainId !== profile.chainId) {
    throw new AppError(
      "ChainIdMismatch",
      `transaction is for chain ${tx.chainId}, profile is ${profile.chainId}`,
    );
  }
  const selector = tx.data.slice(0, 10).toLowerCase();
  const router = profile.uniswap.universalRouter.address;
  const permit2 = profile.uniswap.permit2;
  const weth = profile.wrappedNative;

  if (eq(tx.to, router)) {
    if (selector !== SELECTOR.routerExecute)
      throw unknown(tx, "only execute(bytes,bytes[],uint256) is allowed on the router");
    const { args } = strictDecode(ROUTER_EXECUTE_ABI, tx, TRADING_API_SUFFIX);
    const [commands, , deadline] = args as [Hex, readonly Hex[], bigint];
    return {
      kind: "routerExecute",
      router: getAddress(tx.to),
      commands,
      deadline,
      value: tx.value,
    };
  }

  if (eq(tx.to, permit2)) {
    if (selector !== SELECTOR.permit2Approve)
      throw unknown(tx, "only approve is allowed on Permit2");
    if (tx.value !== 0n) throw unknown(tx, "Permit2.approve carries no value");
    const { args } = strictDecode(PERMIT2_APPROVE_ABI, tx);
    const [token, spender, amount, expiration] = args as [Hex, Hex, bigint, number];
    return {
      kind: "permit2Approve",
      token: getAddress(token),
      spender: getAddress(spender),
      amount,
      expiration: Number(expiration),
    };
  }

  if (eq(tx.to, weth) && selector === SELECTOR.deposit) {
    if (tx.data.length !== 10) throw unknown(tx, "deposit() takes no arguments");
    return { kind: "wrap", amount: tx.value };
  }
  if (eq(tx.to, weth) && selector === SELECTOR.withdraw) {
    if (tx.value !== 0n) throw unknown(tx, "withdraw carries no value");
    const { args } = strictDecode(WETH_ABI, tx);
    return { kind: "unwrap", amount: args[0] as bigint };
  }

  if (selector === SELECTOR.erc20Approve) {
    if (tx.value !== 0n) throw unknown(tx, "approve carries no value");
    const { args } = strictDecode(ERC20_APPROVE_ABI, tx);
    const [spender, amount] = args as [Hex, bigint];
    return { kind: "erc20Approve", token: getAddress(tx.to), spender: getAddress(spender), amount };
  }

  if (selector === SELECTOR.erc20Transfer) {
    if (tx.value !== 0n) throw unknown(tx, "transfer carries no value");
    const { args } = strictDecode(ERC20_TRANSFER_ABI, tx);
    const [to, amount] = args as [Hex, bigint];
    return { kind: "erc20Transfer", token: getAddress(tx.to), to: getAddress(to), amount };
  }

  if (tx.data === "0x") {
    if (tx.value === 0n) throw unknown(tx, "an empty call moves nothing");
    return { kind: "nativeTransfer", to: getAddress(tx.to), amount: tx.value };
  }

  throw unknown(tx, "unrecognized function");
}

/**
 * Decode a contract-call action's one transaction. With a signature, the calldata must be that
 * function's canonical encoding, and the arguments are returned for display. Without one, the
 * call is shown by its selector only.
 */
export function decodeContractCall(tx: TxRequest, signature: string | null): DecodedStep {
  const selector = (tx.data.length >= 10 ? tx.data.slice(0, 10) : tx.data).toLowerCase() as Hex;
  if (signature === null) {
    return {
      kind: "contractCall",
      to: getAddress(tx.to),
      selector,
      signature: null,
      args: null,
      value: tx.value,
    };
  }
  let fn: ReturnType<typeof parseSignature>;
  try {
    fn = parseSignature(signature);
  } catch (e) {
    throw unknown(tx, e instanceof Error ? e.message : "the signature does not parse");
  }
  const { args } = strictDecode([fn] as const, tx);
  return {
    kind: "contractCall",
    to: getAddress(tx.to),
    selector,
    signature: functionText(fn),
    args: displayArgs(args),
    value: tx.value,
  };
}

/** Universal Router command names by type (low 6 bits), for display. */
const COMMAND_NAMES: Record<number, string> = {
  0: "V3_SWAP_EXACT_IN",
  1: "V3_SWAP_EXACT_OUT",
  2: "PERMIT2_TRANSFER_FROM",
  3: "PERMIT2_PERMIT_BATCH",
  4: "SWEEP",
  5: "TRANSFER",
  6: "PAY_PORTION",
  8: "V2_SWAP_EXACT_IN",
  9: "V2_SWAP_EXACT_OUT",
  10: "PERMIT2_PERMIT",
  11: "WRAP_ETH",
  12: "UNWRAP_WETH",
  13: "PERMIT2_TRANSFER_FROM_BATCH",
  14: "BALANCE_CHECK_ERC20",
  16: "V4_SWAP",
  17: "V3_POSITION_MANAGER_PERMIT",
  18: "V3_POSITION_MANAGER_CALL",
  19: "V4_INITIALIZE_POOL",
  20: "V4_POSITION_MANAGER_CALL",
  33: "EXECUTE_SUB_PLAN",
};

/** Name each command in a Universal Router `commands` string. */
export function routerCommandNames(commands: Hex): string[] {
  const bytes = commands.slice(2).match(/../g) ?? [];
  return bytes.map((b) => {
    const type = Number.parseInt(b, 16) & 0x3f;
    return COMMAND_NAMES[type] ?? `UNKNOWN_0x${type.toString(16).padStart(2, "0")}`;
  });
}
