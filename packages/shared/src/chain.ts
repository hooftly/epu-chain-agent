import { z } from "zod";
import { Address } from "./primitives.ts";

/** The most decimals a token may have: more would overflow amount formatting and USD maths. */
export const MAX_DECIMALS = 36;

export const TokenInfo = z.object({
  address: Address,
  symbol: z.string().min(1),
  decimals: z.number().int().min(0).max(MAX_DECIMALS),
  name: z.string().min(1),
});
export type TokenInfo = z.output<typeof TokenInfo>;

export const UniswapDeployment = z.object({
  tradingApi: z.boolean(),
  universalRouter: z.object({ version: z.literal("2.1.2"), address: Address }),
  permit2: Address,
  v3Factory: Address,
  v3QuoterV2: Address,
  v3PositionManager: Address,
  v4PoolManager: Address.optional(),
  v4Quoter: Address.optional(),
  v4StateView: Address.optional(),
  v4PositionManager: Address.optional(),
});
export type UniswapDeployment = z.output<typeof UniswapDeployment>;

/** Configuration for one EVM chain. RPC URLs live in the vault, referenced by `rpcSecret`. */
export const ChainProfile = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, { message: "id must be lowercase kebab-case" }),
  chainId: z.number().int().positive(),
  name: z.string().min(1),
  fork: z.boolean().default(false),
  rpcSecret: z
    .string()
    .regex(/^rpc\.[a-z0-9-]+$/, { message: "rpcSecret must look like rpc.<id>" }),
  explorer: z.url(),
  nativeSymbol: z.string().min(1),
  wrappedNative: Address,
  referenceStable: Address,
  multicall3: Address,
  uniswap: UniswapDeployment,
  tokens: z.array(TokenInfo),
});
export type ChainProfile = z.output<typeof ChainProfile>;

/** The `0x0` address the Trading API uses for the chain's native asset. */
export const NATIVE_TOKEN = "0x0000000000000000000000000000000000000000" as const;
