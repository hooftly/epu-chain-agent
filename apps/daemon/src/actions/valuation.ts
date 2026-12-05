import type { Address, ChainProfile, TokenInfo } from "@epu-chain/shared";
import { usdPrice } from "@epu-chain/uniswap";
import { formatUnits, type PublicClient } from "viem";

/** USD value of `amount` of a token at the 30-minute TWAP; null when no TWAP is available. */
export async function twapValueUsd(
  client: PublicClient,
  profile: ChainProfile,
  token: TokenInfo,
  amount: bigint,
): Promise<number | null> {
  const price = await usdPrice(client, profile, token.address as Address, { mode: "twap" }).catch(
    () => null,
  );
  if (!price) return null;
  return price.price * Number(formatUnits(amount < 0n ? -amount : amount, token.decimals));
}
