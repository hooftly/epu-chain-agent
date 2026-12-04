import {
  type ActionOf,
  type Address,
  AppError,
  type ChainProfile,
  NATIVE_TOKEN,
  type TxRequest,
} from "@epu-chain/shared";
import {
  coerceArgs,
  decodeContractCall,
  decodeStep,
  displayArgs,
  ERC20_APPROVE_ABI,
  ERC20_TRANSFER_ABI,
  functionText,
  PERMIT2_APPROVE_ABI,
  parseSignature,
  WETH_ABI,
} from "@epu-chain/uniswap";
import {
  encodeFunctionData,
  getAddress,
  type Hex,
  isAddress,
  isHex,
  type PublicClient,
  parseAbi,
} from "viem";
import { mainnet } from "viem/chains";
import { normalize } from "viem/ens";
import type { App } from "../app.ts";
import { ACTION_TTL_MS, finishAction, newActionId, parseAmount } from "./prepare.ts";
import { resolveToken } from "./tokens.ts";

const ALLOWANCE_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const PERMIT2_ALLOWANCE_ABI = parseAbi([
  "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
]);

/** An address, or an ENS name and the address it resolves to. */
export interface Resolved {
  address: Address;
  ensName: string | null;
}

/**
 * Resolve an address or an ENS name. ENS is read through mainnet's Universal Resolver, so names
 * work only on chain 1 (a mainnet fork included). Offchain resolvers are not followed.
 */
export async function resolveAddress(
  client: PublicClient,
  profile: ChainProfile,
  query: string,
): Promise<Resolved> {
  const q = query.trim();
  if (isAddress(q, { strict: false })) return { address: getAddress(q), ensName: null };
  if (!q.includes(".")) {
    throw new AppError("BadRequest", `"${q}" is neither an address nor an ENS name`);
  }
  if (profile.chainId !== 1) {
    throw new AppError(
      "BadRequest",
      `ENS names resolve only on Ethereum; give an address on ${profile.name}`,
    );
  }
  let name: string;
  try {
    name = normalize(q);
  } catch {
    throw new AppError("BadRequest", `"${q}" is not a valid ENS name`);
  }
  const resolver = mainnet.contracts.ensUniversalResolver.address;
  let address: Address | null;
  try {
    address = await client.getEnsAddress({ name, universalResolverAddress: resolver });
  } catch {
    throw new AppError(
      "UnavailableOnChain",
      `could not resolve ${name}; it may use an offchain resolver, which the app does not follow`,
    );
  }
  if (!address) throw new AppError("BadRequest", `${name} does not resolve to an address`);
  return { address: getAddress(address), ensName: name };
}

/** The primary ENS name of an address, or null. */
export async function lookupName(
  client: PublicClient,
  profile: ChainProfile,
  address: Address,
): Promise<string | null> {
  if (profile.chainId !== 1) return null;
  return client
    .getEnsName({
      address,
      universalResolverAddress: mainnet.contracts.ensUniversalResolver.address,
    })
    .catch(() => null);
}

/** Whether an address holds contract code. An EIP-7702 delegation alone does not count. */
export async function isContract(client: PublicClient, address: Address): Promise<boolean> {
  const code = await client.getCode({ address });
  return !!code && code !== "0x" && !code.toLowerCase().startsWith("0xef0100");
}

/** Contracts the App knows that hold allowances, with their names. */
export function knownSpenders(profile: ChainProfile): { address: Address; name: string }[] {
  const u = profile.uniswap;
  return [
    { address: u.permit2, name: "Permit2" },
    { address: u.universalRouter.address, name: "Uniswap Universal Router" },
    { address: u.v3PositionManager, name: "Uniswap v3 position manager" },
    ...(u.v4PositionManager
      ? [{ address: u.v4PositionManager, name: "Uniswap v4 position manager" }]
      : []),
  ];
}

export function spenderName(profile: ChainProfile, spender: string): string | null {
  return (
    knownSpenders(profile).find((s) => s.address.toLowerCase() === spender.toLowerCase())?.name ??
    null
  );
}

async function context(app: App) {
  const account = app.wallet.account();
  if (!account) throw new AppError("BadRequest", "no wallet is set up");
  const { client, profile } = await app.activeChain();
  return { account, client, profile };
}

function step(
  account: Address,
  profile: ChainProfile,
  to: Address,
  data: Hex,
  value = 0n,
): TxRequest {
  return { to, from: account, data, value, chainId: profile.chainId };
}

const timing = () => {
  const now = Date.now();
  return { createdAt: now, expiresAt: now + ACTION_TTL_MS, txHashes: [] as Hex[] };
};

export interface SendRequest {
  token: string;
  to: string;
  amount: string;
}

/** Send the native asset or an ERC-20 token to an address or ENS name (Req 23.2). */
export async function prepareSend(
  app: App,
  req: SendRequest,
  sessionId: string | null,
): Promise<ActionOf<"send">> {
  const { account, client, profile } = await context(app);
  const token = await resolveToken(client, profile, req.token);
  const amount = parseAmount(req.amount, token.decimals);
  const { address: recipient, ensName } = await resolveAddress(client, profile, req.to);
  if (recipient === account) throw new AppError("BadRequest", "that is this wallet's own address");
  const native = token.address === NATIVE_TOKEN;
  const tx = native
    ? step(account, profile, recipient, "0x", amount)
    : step(
        account,
        profile,
        token.address,
        encodeFunctionData({
          abi: ERC20_TRANSFER_ABI,
          functionName: "transfer",
          args: [recipient, amount],
        }),
      );
  const label =
    app.policy().recipients.find((r) => r.address.toLowerCase() === recipient.toLowerCase())
      ?.label ?? null;
  return finishAction(app, {
    id: newActionId(),
    sessionId,
    profileId: profile.id,
    account,
    kind: "send",
    summary: {
      token: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
      amount,
      recipient,
      ensName,
      label,
      recipientIsContract: await isContract(client, recipient),
    },
    steps: [tx],
    decoded: [decodeStep(profile, tx)],
    quote: null,
    ...timing(),
  });
}

export interface CallRequest {
  to: string;
  signature?: string;
  args?: unknown[];
  data?: string;
  /** Native asset to send with the call, in human units. */
  value?: string;
}

/** Call any contract function, like `cast send` (Req 23.2, 23.6). It always waits for the owner. */
export async function prepareCall(
  app: App,
  req: CallRequest,
  sessionId: string | null,
): Promise<ActionOf<"call">> {
  const { account, client, profile } = await context(app);
  const { address: target } = await resolveAddress(client, profile, req.to);
  let data: Hex;
  let signature: string | null = null;
  let args: string[] | null = null;
  if (req.signature) {
    let fn: ReturnType<typeof parseSignature>;
    let values: unknown[];
    try {
      fn = parseSignature(req.signature);
      values = coerceArgs(fn, req.args ?? []);
      data = encodeFunctionData({ abi: [fn], args: values });
    } catch (e) {
      throw new AppError("BadRequest", e instanceof Error ? e.message : "the call does not encode");
    }
    if (req.data && req.data.toLowerCase() !== data.toLowerCase()) {
      throw new AppError("BadRequest", "data does not match the signature and arguments given");
    }
    signature = functionText(fn);
    args = displayArgs(values);
  } else if (req.data) {
    if (!isHex(req.data, { strict: true }))
      throw new AppError("BadRequest", "data must be 0x-prefixed hex");
    if (req.args?.length) throw new AppError("BadRequest", "give a signature to pass arguments");
    data = req.data as Hex;
  } else {
    throw new AppError("BadRequest", "give a function signature, or raw calldata as data");
  }
  const value = req.value ? parseAmount(req.value, 18, true) : 0n;
  const tx = step(account, profile, target, data, value);
  return finishAction(app, {
    id: newActionId(),
    sessionId,
    profileId: profile.id,
    account,
    kind: "call",
    summary: {
      target,
      signature,
      args,
      value,
      targetIsContract: await isContract(client, target),
    },
    steps: [tx],
    decoded: [decodeContractCall(tx, signature)],
    quote: null,
    ...timing(),
  });
}

export interface RevokeRequest {
  token: string;
  spender: string;
  via?: "erc20" | "permit2";
}

/** The account's current allowance to a spender, directly or through Permit2. */
export async function readAllowance(
  client: PublicClient,
  profile: ChainProfile,
  owner: Address,
  token: Address,
  spender: Address,
  via: "erc20" | "permit2",
): Promise<{ amount: bigint; expiration: number | null }> {
  if (via === "erc20") {
    const amount = await client.readContract({
      address: token,
      abi: ALLOWANCE_ABI,
      functionName: "allowance",
      args: [owner, spender],
    });
    return { amount, expiration: null };
  }
  const [amount, expiration] = await client.readContract({
    address: profile.uniswap.permit2,
    abi: PERMIT2_ALLOWANCE_ABI,
    functionName: "allowance",
    args: [owner, token, spender],
  });
  return { amount, expiration: Number(expiration) };
}

/** Set a token or Permit2 allowance to zero (Req 23.8). */
export async function prepareRevoke(
  app: App,
  req: RevokeRequest,
  sessionId: string | null,
): Promise<ActionOf<"revoke">> {
  const { account, client, profile } = await context(app);
  const token = await resolveToken(client, profile, req.token);
  if (token.address === NATIVE_TOKEN) {
    throw new AppError("BadRequest", `${token.symbol} has no allowances; name an ERC-20 token`);
  }
  const { address: spender } = await resolveAddress(client, profile, req.spender);
  const via = req.via ?? "erc20";
  const { amount: previous } = await readAllowance(
    client,
    profile,
    account,
    token.address,
    spender,
    via,
  );
  if (previous === 0n) {
    throw new AppError(
      "BadRequest",
      `nothing to revoke: the ${via === "permit2" ? "Permit2 " : ""}allowance of ${token.symbol} to ${spender} is already zero`,
    );
  }
  const tx =
    via === "erc20"
      ? step(
          account,
          profile,
          token.address,
          encodeFunctionData({
            abi: ERC20_APPROVE_ABI,
            functionName: "approve",
            args: [spender, 0n],
          }),
        )
      : step(
          account,
          profile,
          profile.uniswap.permit2,
          encodeFunctionData({
            abi: PERMIT2_APPROVE_ABI,
            functionName: "approve",
            args: [token.address, spender, 0n, 0],
          }),
        );
  return finishAction(app, {
    id: newActionId(),
    sessionId,
    profileId: profile.id,
    account,
    kind: "revoke",
    summary: {
      token: token.address,
      symbol: token.symbol,
      decimals: token.decimals,
      spender,
      spenderName: spenderName(profile, spender),
      via,
      previous,
    },
    steps: [tx],
    decoded: [decodeStep(profile, tx)],
    quote: null,
    ...timing(),
  });
}

/** Wrap the native asset into the wrapped native token, or unwrap it (Req 23.8). */
export async function prepareWrap(
  app: App,
  req: { direction: "wrap" | "unwrap"; amount: string },
  sessionId: string | null,
): Promise<ActionOf<"wrap"> | ActionOf<"unwrap">> {
  const { account, profile } = await context(app);
  const amount = parseAmount(req.amount, 18);
  const tx =
    req.direction === "wrap"
      ? step(
          account,
          profile,
          profile.wrappedNative,
          encodeFunctionData({ abi: WETH_ABI, functionName: "deposit" }),
          amount,
        )
      : step(
          account,
          profile,
          profile.wrappedNative,
          encodeFunctionData({ abi: WETH_ABI, functionName: "withdraw", args: [amount] }),
        );
  const base = {
    id: newActionId(),
    sessionId,
    profileId: profile.id,
    account,
    summary: { amount },
    steps: [tx],
    decoded: [decodeStep(profile, tx)],
    quote: null,
    ...timing(),
  };
  return req.direction === "wrap"
    ? finishAction(app, { ...base, kind: "wrap" as const })
    : finishAction(app, { ...base, kind: "unwrap" as const });
}
