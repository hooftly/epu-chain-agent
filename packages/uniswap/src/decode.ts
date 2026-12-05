import { AppError, type ChainProfile, type DecodedStep, type TxRequest } from "@epu-chain/shared";
import {
  type Address,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  type Hex,
  parseAbi,
  zeroAddress,
} from "viem";
import { V3_NPM_WRITE_ABI, V4_PARAMS, V4_POSM_WRITE_ABI, V4_UNLOCK } from "./lp.ts";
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

  const { v3PositionManager, v4PositionManager } = profile.uniswap;
  if (eq(tx.to, v3PositionManager)) return decodeV3Position(tx);
  if (v4PositionManager && eq(tx.to, v4PositionManager)) return decodeV4Position(tx);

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

type Liquidity = Extract<DecodedStep, { kind: "liquidity" }>;

/**
 * A call to the v3 position manager: `mint`, `increaseLiquidity`, `collect`, or a `multicall` of
 * `decreaseLiquidity` then `collect` on the same position. Nothing else, and never with value:
 * the App pays the native asset as WETH there.
 */
function decodeV3Position(tx: TxRequest): Liquidity {
  if (tx.value !== 0n) throw unknown(tx, "the v3 position manager is paid in WETH, not ETH");
  const base = {
    kind: "liquidity" as const,
    manager: getAddress(tx.to),
    version: "v3" as const,
    token0: null,
    token1: null,
    hooks: null,
    liquidity: null,
    value: 0n,
  };
  const { functionName, args } = strictDecode(V3_NPM_WRITE_ABI, tx);
  type Mint = { token0: Hex; token1: Hex; recipient: Hex };
  type ById = { tokenId: bigint };
  type Collect = ById & { recipient: Hex };
  type Decrease = ById & { liquidity: bigint };
  switch (functionName) {
    case "mint": {
      const p = args[0] as Mint;
      return {
        ...base,
        op: "open",
        tokenId: null,
        token0: getAddress(p.token0),
        token1: getAddress(p.token1),
        recipients: [getAddress(p.recipient)],
      };
    }
    case "increaseLiquidity":
      return { ...base, op: "add", tokenId: (args[0] as ById).tokenId, recipients: [] };
    case "collect": {
      const p = args[0] as Collect;
      return { ...base, op: "collect", tokenId: p.tokenId, recipients: [getAddress(p.recipient)] };
    }
    case "multicall": {
      const calls = args[0] as readonly Hex[];
      if (calls.length !== 2) throw unknown(tx, "a multicall must be a decrease then a collect");
      const inner = calls.map((data) => strictDecode(V3_NPM_WRITE_ABI, { ...tx, data }));
      const [decrease, collect] = inner as [(typeof inner)[0], (typeof inner)[0]];
      if (decrease.functionName !== "decreaseLiquidity" || collect.functionName !== "collect")
        throw unknown(tx, "a multicall must be a decrease then a collect");
      const d = decrease.args[0] as Decrease;
      const c = collect.args[0] as Collect;
      if (d.tokenId !== c.tokenId)
        throw unknown(tx, "the decrease and collect name different positions");
      return {
        ...base,
        op: d.liquidity === 0n ? "collect" : "remove",
        tokenId: d.tokenId,
        liquidity: d.liquidity,
        recipients: [getAddress(c.recipient)],
      };
    }
    default:
      throw unknown(tx, `${functionName} is not allowed on the v3 position manager`);
  }
}

/**
 * A v4 `modifyLiquidities` call in one of the shapes the App builds: mint then settle the pair;
 * increase then close each currency; or decrease then take the pair. A sweep of native ETH back
 * to the sender follows a mint or increase that pays ETH, and only then. Every nested encoding
 * must be canonical, and hook data must be empty.
 */
function decodeV4Position(tx: TxRequest): Liquidity {
  const { args } = strictDecode(V4_POSM_WRITE_ABI, tx);
  const unlock = args[0] as Hex;
  let actions: Hex;
  let params: readonly Hex[];
  try {
    [actions, params] = decodeAbiParameters(V4_UNLOCK, unlock);
  } catch {
    throw unknown(tx, "the unlock data does not decode");
  }
  if (!eq(encodeAbiParameters(V4_UNLOCK, [actions, params]), unlock))
    throw unknown(tx, "the unlock data is not canonically encoded");
  const codes = actions.length > 2 ? [...Buffer.from(actions.slice(2), "hex")] : [];
  if (codes.length !== params.length) throw unknown(tx, "actions and parameters differ in count");
  const decoded = codes.map((code, i) => {
    const types = (V4_PARAMS as Record<number, (typeof V4_PARAMS)[keyof typeof V4_PARAMS]>)[code];
    if (!types) throw unknown(tx, `v4 action 0x${code.toString(16)} is not allowed`);
    const raw = params[i] as Hex;
    let values: readonly unknown[];
    try {
      values = decodeAbiParameters(types, raw);
    } catch {
      throw unknown(tx, `v4 action 0x${code.toString(16)} does not decode`);
    }
    if (!eq(encodeAbiParameters(types, values as never), raw))
      throw unknown(tx, `v4 action 0x${code.toString(16)} is not canonically encoded`);
    return { code, values };
  });
  const shape = codes.map((c) => c.toString(16).padStart(2, "0")).join(",");
  const at = (i: number) => decoded[i]?.values as readonly unknown[];
  const noHookData = (data: unknown) => {
    if (data !== "0x") throw unknown(tx, "hook data must be empty");
  };
  const native = (c: Hex) => BigInt(c) === 0n;
  /** The trailing SWEEP a call paying ETH must end with, returning what is left; its recipient. */
  const sweep = (paysEth: boolean, from: number): Address[] => {
    const has = codes.length === from + 1;
    if (!paysEth) {
      if (has || tx.value !== 0n)
        throw unknown(tx, "only a call paying ETH carries value or sweeps");
      return [];
    }
    if (!has) throw unknown(tx, "a call paying ETH must sweep what is left back");
    const [currency, to] = at(from) as [Hex, Hex];
    if (!native(currency)) throw unknown(tx, "only native ETH is swept");
    return [getAddress(to)];
  };
  const base = { kind: "liquidity" as const, manager: getAddress(tx.to), version: "v4" as const };

  if (shape === "02,0d" || shape === "02,0d,14") {
    const [key, , , liquidity, , , owner, hookData] = at(0) as [
      { currency0: Hex; currency1: Hex; hooks: Hex },
      number,
      number,
      bigint,
      bigint,
      bigint,
      Hex,
      Hex,
    ];
    noHookData(hookData);
    const [s0, s1] = at(1) as [Hex, Hex];
    if (!eq(s0, key.currency0) || !eq(s1, key.currency1))
      throw unknown(tx, "the settled currencies are not the pool's");
    const refunds = sweep(native(key.currency0), 2);
    return {
      ...base,
      op: "open",
      tokenId: null,
      token0: getAddress(key.currency0),
      token1: getAddress(key.currency1),
      hooks: getAddress(key.hooks),
      liquidity,
      recipients: [getAddress(owner), ...refunds],
      value: tx.value,
    };
  }
  if (shape === "00,12,12" || shape === "00,12,12,14") {
    const [tokenId, liquidity, , , hookData] = at(0) as [bigint, bigint, bigint, bigint, Hex];
    noHookData(hookData);
    const [c0] = at(1) as [Hex];
    const [c1] = at(2) as [Hex];
    if (BigInt(c0) >= BigInt(c1)) throw unknown(tx, "the closed currencies are not in pool order");
    const refunds = sweep(native(c0), 3);
    return {
      ...base,
      op: "add",
      tokenId,
      token0: getAddress(c0),
      token1: getAddress(c1),
      hooks: null,
      liquidity,
      // CLOSE_CURRENCY pays any credit, such as fees collected by the increase, to the sender.
      recipients: [getAddress(tx.from), ...refunds],
      value: tx.value,
    };
  }
  if (shape === "01,11") {
    if (tx.value !== 0n) throw unknown(tx, "a decrease carries no value");
    const [tokenId, liquidity, , , hookData] = at(0) as [bigint, bigint, bigint, bigint, Hex];
    noHookData(hookData);
    const [c0, c1, recipient] = at(1) as [Hex, Hex, Hex];
    if (BigInt(c0) >= BigInt(c1)) throw unknown(tx, "the taken currencies are not in pool order");
    return {
      ...base,
      op: liquidity === 0n ? "collect" : "remove",
      tokenId,
      token0: getAddress(c0),
      token1: getAddress(c1),
      hooks: null,
      liquidity,
      recipients: [getAddress(recipient)],
      value: 0n,
    };
  }
  throw unknown(tx, `v4 actions ${shape || "(none)"} are not a shape the App builds`);
}

/** The zero address, for comparing a v4 pool's hooks. */
export const NO_HOOKS = zeroAddress;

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
