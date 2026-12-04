import type { SimResult } from "@epu-chain/shared";

const BPS = 10_000n;

/**
 * Whether a fresh simulation is worse for the account than the one the owner approved, beyond
 * `toleranceBps`. A contract call may move any token, so what the owner approved is the
 * simulation itself. Before signing, no token may leave in a larger amount (or leave at all, if
 * it did not before), no token may arrive in a smaller amount, and no NFT may leave that did not
 * before. Returns the first difference found, or null.
 */
export function worseThanApproved(
  approved: SimResult,
  now: SimResult,
  toleranceBps: number,
): string | null {
  const before = lowerKeys(approved.deltas);
  const after = lowerKeys(now.deltas);
  const tol = BigInt(Math.max(0, Math.floor(toleranceBps)));
  for (const token of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[token] ?? 0n;
    const is = after[token] ?? 0n;
    if (is >= was) continue;
    if (is < 0n) {
      // More leaves now. Allowed only within the tolerance of what was approved to leave.
      const out = -is;
      const allowed = was < 0n ? -was + (-was * tol) / BPS : 0n;
      if (out > allowed) return `${token} would now leave the account in a larger amount`;
    } else {
      // Less arrives now (was > is >= 0).
      if (is < was - (was * tol) / BPS) return `less of ${token} would now arrive`;
    }
  }
  const nftKey = (n: SimResult["nftTransfers"][number]) =>
    `${n.contract.toLowerCase()}:${n.tokenId}`;
  // How many of each NFT leave: one for ERC-721, the amount for ERC-1155.
  const outgoing = (s: SimResult) => {
    const m = new Map<string, bigint>();
    for (const n of s.nftTransfers) {
      if (n.direction === "out") m.set(nftKey(n), (m.get(nftKey(n)) ?? 0n) + (n.amount ?? 1n));
    }
    return m;
  };
  const allowedOut = outgoing(approved);
  for (const [key, count] of outgoing(now)) {
    if (count > (allowedOut.get(key) ?? 0n)) {
      const [contract, tokenId] = key.split(":");
      return `NFT ${tokenId} of ${contract} would now leave the account`;
    }
  }
  return null;
}

function lowerKeys(deltas: Record<string, bigint>): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(deltas))
    out[k.toLowerCase()] = (out[k.toLowerCase()] ?? 0n) + v;
  return out;
}
