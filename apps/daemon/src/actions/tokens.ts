import {
  type Address,
  AppError,
  type ChainProfile,
  MAX_DECIMALS,
  NATIVE_TOKEN,
  type TokenInfo,
} from "@epu-chain/shared";
import { getAddress, isAddress, type PublicClient, parseAbi } from "viem";

const ERC20 = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

/** The chain's native asset as a token entry, under the Trading API's zero address. */
export function nativeToken(profile: ChainProfile): TokenInfo {
  return {
    address: NATIVE_TOKEN as Address,
    symbol: profile.nativeSymbol,
    decimals: 18,
    name: profile.nativeSymbol,
  };
}

/**
 * Resolve a symbol or address to a token. Profile tokens and the native asset match by symbol;
 * any other address is read onchain.
 */
export async function resolveToken(
  client: PublicClient,
  profile: ChainProfile,
  query: string,
): Promise<TokenInfo> {
  const q = query.trim();
  const native = nativeToken(profile);
  if (q.toLowerCase() === native.symbol.toLowerCase() || q.toLowerCase() === NATIVE_TOKEN)
    return native;
  if (isAddress(q, { strict: false })) {
    const address = getAddress(q);
    const known = profile.tokens.find((t) => t.address === address);
    if (known) return known;
    try {
      const [symbol, decimals] = await Promise.all([
        client.readContract({ address, abi: ERC20, functionName: "symbol" }),
        client.readContract({ address, abi: ERC20, functionName: "decimals" }),
      ]);
      if (decimals > MAX_DECIMALS) {
        throw new AppError(
          "BadRequest",
          `${address} reports ${decimals} decimals; the App handles tokens with at most ${MAX_DECIMALS}`,
        );
      }
      return { address, symbol, decimals, name: symbol };
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError(
        "BadRequest",
        `${address} does not look like an ERC-20 token on ${profile.name}`,
      );
    }
  }
  const matches = profile.tokens.filter((t) => t.symbol.toLowerCase() === q.toLowerCase());
  if (matches.length === 1) return matches[0] as TokenInfo;
  throw new AppError(
    "BadRequest",
    `unknown token "${q}" on ${profile.name}; pass its address instead`,
  );
}
