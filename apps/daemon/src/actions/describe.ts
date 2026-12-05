import type { PendingAction } from "@epu-chain/shared";
import { formatUnits } from "viem";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** A one-line description of an action, for the Activity Log and the agent. */
export function actionTitle(a: PendingAction): string {
  switch (a.kind) {
    case "swap": {
      const s = a.summary;
      return `swap ${formatUnits(s.amountIn, s.decimalsIn)} ${s.symbolIn} → ${formatUnits(s.amountOut, s.decimalsOut)} ${s.symbolOut}`;
    }
    case "wrap":
    case "unwrap": {
      const native = a.tokens["0x0000000000000000000000000000000000000000"]?.symbol ?? "ETH";
      const from = a.kind === "wrap" ? native : `W${native}`;
      return `${a.kind} ${formatUnits(a.summary.amount, 18)} ${from}`;
    }
    case "send": {
      const s = a.summary;
      const who = s.label ?? s.ensName ?? short(s.recipient);
      return `send ${formatUnits(s.amount, s.decimals)} ${s.symbol} to ${who}`;
    }
    case "call": {
      const s = a.summary;
      return `call ${s.signature ?? (a.decoded[0]?.kind === "contractCall" ? a.decoded[0].selector : "contract")} on ${short(s.target)}`;
    }
    case "revoke": {
      const s = a.summary;
      return `revoke ${s.symbol} allowance of ${s.spenderName ?? short(s.spender)}${s.via === "permit2" ? " (Permit2)" : ""}`;
    }
    case "liquidity": {
      const s = a.summary;
      const pool = `${s.base}/${s.quote} ${s.fee / 10_000}%`;
      const id = s.tokenId === null ? "" : ` #${s.tokenId}`;
      const amounts = `${formatUnits(s.amount0, s.decimals0)} ${s.symbol0} + ${formatUnits(s.amount1, s.decimals1)} ${s.symbol1}`;
      switch (s.op) {
        case "open":
          return `open ${s.version} ${pool} position with ${amounts}`;
        case "add":
          return `add ${amounts} to ${s.version} position${id}`;
        case "remove":
          return `remove ${s.percent ?? 100}% of ${s.version} position${id}`;
        case "collect":
          return `collect fees of ${s.version} position${id}`;
        case "rebalance":
          return `rebalance ${s.version} position${id} in ${pool} to ${s.priceLower}–${s.priceUpper} ${s.quote} per ${s.base}`;
      }
    }
  }
}
