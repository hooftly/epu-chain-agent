import {
  autopilotMayApprove,
  changedFields,
  needsAdditions,
  ownerMayApprove,
  withAdditions,
} from "@epu-chain/policy";
import { type ActivitySource, AppError, type PendingAction } from "@epu-chain/shared";
import type { App } from "../app.ts";
import { actionTitle } from "./describe.ts";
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
      title: actionTitle(action),
      ...(action.kind === "swap"
        ? { symbolIn: action.summary.symbolIn, symbolOut: action.summary.symbolOut }
        : {}),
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

/** Actions with an approval under way. Checking the password takes time, and a second approval
 * of the same action in that window must not start a second signing. */
const approving = new Set<string>();

export interface ApproveOptions {
  /**
   * Also add to the Policy what the action needs and it does not list (`policy.additions`), so
   * actions like it are allowed from now on. A Loosening Change: it needs the password.
   */
  remember?: boolean;
  /** The Address Book name for a recipient added this way. */
  recipientLabel?: string;
}

/**
 * The owner approves an action. Safety violations block it. If the wallet is locked, the password
 * unlocks it for this one signature and it locks again afterwards. With `remember`, the Policy
 * gains what the action needs once the password is confirmed, just before the approval.
 */
export async function approve(
  app: App,
  id: string,
  password: string | undefined,
  source: ActivitySource,
  opts: ApproveOptions = {},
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
  const additions = action.policy.additions;
  const label = opts.recipientLabel?.trim();
  if (opts.remember) {
    if (!needsAdditions(additions))
      throw new AppError("BadRequest", "this action needs nothing added to your policy");
    if (!password) throw new AppError("WrongPassword", "adding to your policy needs the password");
    if (additions.recipients.length && !label)
      throw new AppError("BadRequest", "name the recipient for your Address Book");
  }
  if (app.wallet.state !== "unlocked" && !password)
    throw new AppError("Locked", "the wallet is locked: approve with the password to sign once");
  if (approving.has(id)) throw new AppError("BadRequest", `action ${id} is already being approved`);
  approving.add(id);
  let oneTime = false;
  try {
    if (app.wallet.state !== "unlocked") {
      await app.wallet.unlock(password as string, null);
      oneTime = true;
    } else if (opts.remember) {
      await app.wallet.checkPassword(password as string);
    }
    // It may have been rejected or expired while the password was checked.
    const current = app.store.getAction(id);
    if (current?.status !== "awaiting_approval")
      throw new AppError("BadRequest", `action ${id} is ${current?.status ?? "gone"}`);
    if (Date.now() >= current.expiresAt) {
      expire(app, current);
      throw new AppError("Expired", `action ${id} has expired`);
    }
    if (opts.remember && needsAdditions(additions)) {
      const before = app.policy();
      const next = withAdditions(before, current.profileId, additions, label);
      app.store.setPolicy(next);
      app.log(
        "policy.change",
        source,
        { loosening: true, fields: changedFields(before, next) },
        { actionId: id },
      );
    }
    const approved = app.saveAction({ ...current, status: "approved" });
    app.log("action.approved", source, { oneTimeUnlock: oneTime }, { actionId: id });
    const done = runExecute(app, id, "owner").finally(() => {
      approving.delete(id);
      if (oneTime) app.wallet.lock();
    });
    return { action: approved, done };
  } catch (e) {
    approving.delete(id);
    if (oneTime) app.wallet.lock();
    throw e;
  }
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
