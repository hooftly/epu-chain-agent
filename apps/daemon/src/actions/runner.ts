import { autopilotMayApprove, ownerMayApprove } from "@epu-chain/policy";
import { type ActivitySource, AppError, type PendingAction } from "@epu-chain/shared";
import type { App } from "../app.ts";
import { execute } from "./execute.ts";

/**
 * Decide what happens to a freshly prepared action: Autopilot signs it when unpaused, unlocked
 * and every check passes; an action with a safety violation is refused outright, since nobody may
 * approve it; anything else waits for the owner.
 */
export function submitPrepared(
  app: App,
  action: PendingAction,
  source: ActivitySource = "agent",
): PendingAction {
  app.log(
    "action.prepared",
    source,
    {
      kind: action.kind,
      symbolIn: action.summary.symbolIn,
      symbolOut: action.summary.symbolOut,
      violations: action.policy.violations,
    },
    { actionId: action.id },
  );
  const policy = app.policy();
  if (!ownerMayApprove(action.policy)) {
    const refused = app.saveAction({ ...action, status: "refused_by_policy" });
    app.log(
      "action.refused",
      "daemon",
      { violations: action.policy.violations },
      { actionId: action.id },
    );
    return refused;
  }
  if (autopilotMayApprove(policy, action.policy) && app.wallet.state === "unlocked") {
    const approved = app.saveAction({ ...action, status: "auto_approved" });
    app.log("action.approved", "autopilot", {}, { actionId: action.id });
    void runExecute(app, action.id, "autopilot");
    return approved;
  }
  return app.saveAction({ ...action, status: "awaiting_approval" });
}

/**
 * The owner approves an action. Safety violations block it. If the wallet is locked, the password
 * unlocks it for this one signature and it locks again afterwards.
 */
export async function approve(
  app: App,
  id: string,
  password: string | undefined,
  source: ActivitySource,
): Promise<{ action: PendingAction; done: Promise<PendingAction> }> {
  const action = app.store.getAction(id);
  if (!action) throw new AppError("BadRequest", `no action ${id}`);
  if (action.status !== "awaiting_approval")
    throw new AppError("BadRequest", `action ${id} is ${action.status}`);
  if (Date.now() >= action.expiresAt) {
    expire(app, action);
    throw new AppError("Expired", `action ${id} has expired`);
  }
  if (!ownerMayApprove(action.policy))
    throw new AppError("PolicyRefused", "a safety check failed; this action cannot be approved");
  let oneTime = false;
  if (app.wallet.state !== "unlocked") {
    if (!password)
      throw new AppError("Locked", "the wallet is locked: approve with the password to sign once");
    await app.wallet.unlock(password, null);
    oneTime = true;
  }
  const approved = app.saveAction({ ...action, status: "approved" });
  app.log("action.approved", source, { oneTimeUnlock: oneTime }, { actionId: id });
  const done = runExecute(app, id, "owner").finally(() => {
    if (oneTime) app.wallet.lock();
  });
  return { action: approved, done };
}

/**
 * Run `execute`, and if it throws before reaching a final status (for example the RPC is down),
 * mark the action failed so it never sits approved forever.
 */
export async function runExecute(
  app: App,
  id: string,
  approver: "owner" | "autopilot",
): Promise<PendingAction> {
  try {
    return await execute(app, id, approver);
  } catch (e) {
    const current = app.store.getAction(id);
    if (current && ["approved", "auto_approved", "signing"].includes(current.status)) {
      const failed = app.saveAction({ ...current, status: "failed" });
      app.log("action.failed", "daemon", { reason: app.errorText(e) }, { actionId: id });
      return failed;
    }
    throw e;
  }
}

export function reject(app: App, id: string, source: ActivitySource): PendingAction {
  const action = app.store.getAction(id);
  if (!action) throw new AppError("BadRequest", `no action ${id}`);
  if (action.status !== "awaiting_approval" && action.status !== "prepared") {
    throw new AppError("BadRequest", `action ${id} is ${action.status}`);
  }
  const rejected = app.saveAction({ ...action, status: "rejected" });
  app.log("action.rejected", source, {}, { actionId: id });
  return rejected;
}

function expire(app: App, action: PendingAction): void {
  app.saveAction({ ...action, status: "expired" });
  app.log("action.expired", "daemon", {}, { actionId: action.id });
}

/** Mark waiting actions whose time is up as expired. */
export function sweepExpired(app: App, now = Date.now()): number {
  let n = 0;
  for (const a of app.store.listActions([
    "prepared",
    "awaiting_approval",
    "approved",
    "auto_approved",
  ])) {
    if (now >= a.expiresAt && (a.status === "prepared" || a.status === "awaiting_approval")) {
      expire(app, a);
      n++;
    }
  }
  return n;
}
