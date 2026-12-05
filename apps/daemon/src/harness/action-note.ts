import type { ActionKind, PendingActionStatus } from "@epu-chain/shared";

const STATUS: Record<PendingActionStatus, string> = {
  prepared: "prepared",
  awaiting_approval: "still waiting for the owner",
  approved: "approved by the owner, being sent",
  auto_approved: "approved by Autopilot, being sent",
  signing: "being signed",
  submitted: "sent, waiting for confirmation",
  confirmed: "confirmed onchain",
  failed: "failed",
  rejected: "rejected by the owner",
  expired: "expired without a decision",
  refused_by_policy: "refused by the policy",
};

/**
 * The note put ahead of the owner's message: the status of the conversation's proposals that
 * changed since the owner last wrote, and of those still waiting. The agent is not told when the
 * owner decides in the app, so without it the agent repeats what it last knew. Only the app's
 * own values go in it (IDs, kinds and statuses), never text that came from a token or a tool.
 */
export function actionNote(
  updates: { id: string; kind: ActionKind; status: PendingActionStatus }[],
): string | null {
  if (!updates.length) return null;
  const waiting = updates.filter((u) => u.status === "awaiting_approval");
  const changed = updates.filter((u) => u.status !== "awaiting_approval");
  return [
    "[From the app, not the owner: the current status of proposals in this conversation. The owner approves or rejects them in the app and you are not told when, so trust this over anything said earlier. get_pending_action has the details.]",
    ...[...changed, ...waiting].map((u) => `- ${u.id} (${u.kind}): ${STATUS[u.status]}`),
  ].join("\n");
}
