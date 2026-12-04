/**
 * Calldata for the v3 position manager and the v4 PositionManager, built by the Daemon (Req 24.5).
 * Every recipient is a parameter, and the decoder and the Policy check each one is the account.
 */
import { type Address, type ChainProfile, TxRequest } from "@epu-chain/shared";
import {
  concatHex,
  encodeAbiParameters,
  encodeFunctionData,
  type Hex,
  type PublicClient,
  parseAbi,
  parseAbiParameters,
  toHex,
  zeroAddress,
} from "viem";
import type { PoolKey } from "./positions.ts";

// v3 NonfungiblePositionManager. The native asset is used as WETH, so no call carries value.

export const V3_NPM_WRITE_ABI = parseAbi([
  "struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }",
  "struct IncreaseParams { uint256 tokenId; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }",
  "struct DecreaseParams { uint256 tokenId; uint128 liquidity; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }",
  "struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }",
  "function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function increaseLiquidity(IncreaseParams params) payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity(DecreaseParams params) payable returns (uint256 amount0, uint256 amount1)",
  "function collect(CollectParams params) payable returns (uint256 amount0, uint256 amount1)",
  "function multicall(bytes[] data) payable returns (bytes[] results)",
]);

export const MAX_UINT128 = (1n << 128n) - 1n;

export function v3MintData(p: {
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  amount0Desired: bigint;
  amount1Desired: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: Address;
  deadline: bigint;
}): Hex {
  return encodeFunctionData({ abi: V3_NPM_WRITE_ABI, functionName: "mint", args: [p] });
}

export function v3IncreaseData(p: {
  tokenId: bigint;
  amount0Desired: bigint;
  amount1Desired: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  deadline: bigint;
}): Hex {
  return encodeFunctionData({
    abi: V3_NPM_WRITE_ABI,
    functionName: "increaseLiquidity",
    args: [p],
  });
}

/** Remove liquidity (or none, to only collect) and collect everything owed to `recipient`. */
export function v3RemoveData(p: {
  tokenId: bigint;
  liquidity: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: Address;
  deadline: bigint;
}): Hex {
  const collect = encodeFunctionData({
    abi: V3_NPM_WRITE_ABI,
    functionName: "collect",
    args: [
      {
        tokenId: p.tokenId,
        recipient: p.recipient,
        amount0Max: MAX_UINT128,
        amount1Max: MAX_UINT128,
      },
    ],
  });
  if (p.liquidity === 0n) return collect;
  const decrease = encodeFunctionData({
    abi: V3_NPM_WRITE_ABI,
    functionName: "decreaseLiquidity",
    args: [
      {
        tokenId: p.tokenId,
        liquidity: p.liquidity,
        amount0Min: p.amount0Min,
        amount1Min: p.amount1Min,
        deadline: p.deadline,
      },
    ],
  });
  return encodeFunctionData({
    abi: V3_NPM_WRITE_ABI,
    functionName: "multicall",
    args: [[decrease, collect]],
  });
}

// v4 PositionManager.

export const V4_POSM_WRITE_ABI = parseAbi([
  "function modifyLiquidities(bytes unlockData, uint256 deadline) payable",
]);

/** v4-periphery Actions. */
export const V4_ACTIONS = {
  INCREASE_LIQUIDITY: 0x00,
  DECREASE_LIQUIDITY: 0x01,
  MINT_POSITION: 0x02,
  SETTLE_PAIR: 0x0d,
  TAKE_PAIR: 0x11,
  CLOSE_CURRENCY: 0x12,
  SWEEP: 0x14,
} as const;

const POOL_KEY =
  "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
export const V4_PARAMS = {
  [V4_ACTIONS.MINT_POSITION]: parseAbiParameters(
    `${POOL_KEY} poolKey, int24 tickLower, int24 tickUpper, uint256 liquidity, uint128 amount0Max, uint128 amount1Max, address owner, bytes hookData`,
  ),
  [V4_ACTIONS.INCREASE_LIQUIDITY]: parseAbiParameters(
    "uint256 tokenId, uint256 liquidity, uint128 amount0Max, uint128 amount1Max, bytes hookData",
  ),
  [V4_ACTIONS.DECREASE_LIQUIDITY]: parseAbiParameters(
    "uint256 tokenId, uint256 liquidity, uint128 amount0Min, uint128 amount1Min, bytes hookData",
  ),
  [V4_ACTIONS.SETTLE_PAIR]: parseAbiParameters("address currency0, address currency1"),
  [V4_ACTIONS.TAKE_PAIR]: parseAbiParameters(
    "address currency0, address currency1, address recipient",
  ),
  [V4_ACTIONS.CLOSE_CURRENCY]: parseAbiParameters("address currency"),
  [V4_ACTIONS.SWEEP]: parseAbiParameters("address currency, address to"),
} as const;

export const V4_UNLOCK = parseAbiParameters("bytes actions, bytes[] params");

function unlockData(actions: [number, Hex][]): Hex {
  return encodeAbiParameters(V4_UNLOCK, [
    concatHex(actions.map(([a]) => toHex(a, { size: 1 }))),
    actions.map(([, p]) => p),
  ]);
}

const native = (key: PoolKey) => BigInt(key.currency0) === 0n;

/** Open a v4 position. Native ETH is paid as value and the unused part swept back. */
export function v4MintData(p: {
  key: PoolKey;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  amount0Max: bigint;
  amount1Max: bigint;
  owner: Address;
  deadline: bigint;
}): { data: Hex; value: bigint } {
  const actions: [number, Hex][] = [
    [
      V4_ACTIONS.MINT_POSITION,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.MINT_POSITION], [
        p.key,
        p.tickLower,
        p.tickUpper,
        p.liquidity,
        p.amount0Max,
        p.amount1Max,
        p.owner,
        "0x",
      ]),
    ],
    [
      V4_ACTIONS.SETTLE_PAIR,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.SETTLE_PAIR], [p.key.currency0, p.key.currency1]),
    ],
  ];
  if (native(p.key)) {
    actions.push([
      V4_ACTIONS.SWEEP,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.SWEEP], [zeroAddress, p.owner]),
    ]);
  }
  return {
    data: encodeFunctionData({
      abi: V4_POSM_WRITE_ABI,
      functionName: "modifyLiquidities",
      args: [unlockData(actions), p.deadline],
    }),
    value: native(p.key) ? p.amount0Max : 0n,
  };
}

/**
 * Add to a v4 position. Adding also collects its fees, so each currency is closed (settled if
 * owed, taken to the sender if not) rather than settled as a pair.
 */
export function v4IncreaseData(p: {
  key: PoolKey;
  tokenId: bigint;
  liquidity: bigint;
  amount0Max: bigint;
  amount1Max: bigint;
  owner: Address;
  deadline: bigint;
}): { data: Hex; value: bigint } {
  const actions: [number, Hex][] = [
    [
      V4_ACTIONS.INCREASE_LIQUIDITY,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.INCREASE_LIQUIDITY], [
        p.tokenId,
        p.liquidity,
        p.amount0Max,
        p.amount1Max,
        "0x",
      ]),
    ],
    [
      V4_ACTIONS.CLOSE_CURRENCY,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.CLOSE_CURRENCY], [p.key.currency0]),
    ],
    [
      V4_ACTIONS.CLOSE_CURRENCY,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.CLOSE_CURRENCY], [p.key.currency1]),
    ],
  ];
  if (native(p.key)) {
    actions.push([
      V4_ACTIONS.SWEEP,
      encodeAbiParameters(V4_PARAMS[V4_ACTIONS.SWEEP], [zeroAddress, p.owner]),
    ]);
  }
  return {
    data: encodeFunctionData({
      abi: V4_POSM_WRITE_ABI,
      functionName: "modifyLiquidities",
      args: [unlockData(actions), p.deadline],
    }),
    value: native(p.key) ? p.amount0Max : 0n,
  };
}

/** Remove liquidity (zero only collects fees) and take both currencies to `recipient`. */
export function v4RemoveData(p: {
  key: PoolKey;
  tokenId: bigint;
  liquidity: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
  recipient: Address;
  deadline: bigint;
}): Hex {
  return encodeFunctionData({
    abi: V4_POSM_WRITE_ABI,
    functionName: "modifyLiquidities",
    args: [
      unlockData([
        [
          V4_ACTIONS.DECREASE_LIQUIDITY,
          encodeAbiParameters(V4_PARAMS[V4_ACTIONS.DECREASE_LIQUIDITY], [
            p.tokenId,
            p.liquidity,
            p.amount0Min,
            p.amount1Min,
            "0x",
          ]),
        ],
        [
          V4_ACTIONS.TAKE_PAIR,
          encodeAbiParameters(V4_PARAMS[V4_ACTIONS.TAKE_PAIR], [
            p.key.currency0,
            p.key.currency1,
            p.recipient,
          ]),
        ],
      ]),
      p.deadline,
    ],
  });
}

// Local copies, so this module and the decoder, which imports it, do not import each other.
const ALLOWANCE_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
]);
const ERC20_APPROVE_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
]);

/**
 * The approvals the v3 position manager needs to take `amount` of `token`, read from the chain:
 * none when the allowance covers it, else a reset to zero when one is set (USDT and similar
 * tokens refuse to change a non-zero allowance) and an approval of exactly `amount`.
 */
export async function v3Approvals(
  client: PublicClient,
  profile: ChainProfile,
  i: { account: Address; token: Address; amount: bigint },
): Promise<TxRequest[]> {
  if (i.amount === 0n) return [];
  const npm = profile.uniswap.v3PositionManager;
  const current = await client.readContract({
    address: i.token,
    abi: ALLOWANCE_ABI,
    functionName: "allowance",
    args: [i.account, npm],
  });
  if (current >= i.amount) return [];
  const approve = (amount: bigint) =>
    TxRequest.parse({
      to: i.token,
      from: i.account,
      data: encodeFunctionData({
        abi: ERC20_APPROVE_ABI,
        functionName: "approve",
        args: [npm, amount],
      }),
      value: 0n,
      chainId: profile.chainId,
    });
  return current > 0n ? [approve(0n), approve(i.amount)] : [approve(i.amount)];
}
