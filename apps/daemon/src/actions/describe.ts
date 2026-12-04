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
  }
}
