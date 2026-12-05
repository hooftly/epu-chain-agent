import {
  type ApprovalMode,
  SAFETY_VIOLATIONS,
  type Violation,
  type WalletState,
} from "@epu-chain/shared";

export interface GateInput {
  approver: "owner" | "autopilot";
  approvalMode: ApprovalMode;
  paused: boolean;
  wallet: WalletState;
  now: number;
  expiresAt: number;
  /** Result of the re-simulation just before signing. */
  simOk: boolean;
  /** Result of the re-evaluation just before signing. */
  violations: Violation[];
  keystoreForkOnly: boolean;
  profileFork: boolean;
  /** Whether the key that would sign is the account the action was prepared and simulated for. */
  signerMatches: boolean;
}

export type GateResult = { ok: true } | { ok: false; reason: string };

/**
 * Property 4, the sign gate. `execute` signs only if this returns ok:
 * the owner approved, or Autopilot approved while unpaused with every check passing; the wallet
 * is unlocked; the action has not expired; re-simulation succeeded; re-evaluation shows no
 * safety violation; the keystore and profile are on the same side of the fork line; and the key
 * that would sign is the account the action was prepared for.
 */
export function signGate(i: GateInput): GateResult {
  if (i.approver === "autopilot") {
    if (i.approvalMode !== "autopilot") return { ok: false, reason: "Autopilot is off" };
    if (i.paused) return { ok: false, reason: "Autopilot is paused" };
    if (i.violations.length > 0) return { ok: false, reason: `policy: ${i.violations.join(", ")}` };
  }
  if (i.wallet !== "unlocked") return { ok: false, reason: "the wallet is locked" };
  if (!i.signerMatches)
    return { ok: false, reason: "the active keystore is not the account this action is for" };
  if (i.now >= i.expiresAt) return { ok: false, reason: "the action has expired" };
  if (!i.simOk) return { ok: false, reason: "re-simulation failed" };
  const safety = i.violations.filter((v) => SAFETY_VIOLATIONS.has(v));
  if (safety.length > 0) return { ok: false, reason: `policy: ${safety.join(", ")}` };
  if (i.keystoreForkOnly !== i.profileFork)
    return { ok: false, reason: "keystore and chain are on opposite sides of the fork line" };
  return { ok: true };
}
