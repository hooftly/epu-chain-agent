import { autopilotMayApprove, ownerMayApprove, worseThanApproved } from "@epu-chain/policy";
import {
  AppError,
  type ChainProfile,
  type DecodedStep,
  type PendingAction,
} from "@epu-chain/shared";
import { decodeContractCall, decodeStep } from "@epu-chain/uniswap";
import { type Hex, keccak256, type TransactionReceipt, toHex } from "viem";
import type { App } from "../app.ts";
import { saveV4Ids } from "../mcp/positions.ts";
import { signGate } from "./gate.ts";
import { policyCheck, spendersFor } from "./prepare.ts";
import { simulateBundle } from "./simulate.ts";

export const RECEIPT_TIMEOUT_MS = 3 * 60 * 1000;
const TRANSFER = keccak256(toHex("Transfer(address,address,uint256)"));

/**
 * The ID of a v4 position the receipt shows the PositionManager minting to the account, if any.
 * The v4 PositionManager cannot list an owner's positions, so the App keeps the IDs it minted.
 */
function mintedV4Id(action: PendingAction, receipt: TransactionReceipt): bigint | null {
  if (
    action.kind !== "liquidity" ||
    action.summary.version !== "v4" ||
    (action.summary.op !== "open" && action.summary.op !== "rebalance")
  )
    return null;
  const log = receipt.logs.find(
    (l) =>
      l.address.toLowerCase() === action.summary.manager.toLowerCase() &&
      l.topics.length === 4 &&
      l.topics[0] === TRANSFER &&
      BigInt(l.topics[1] as Hex) === 0n &&
      BigInt(l.topics[2] as Hex) === BigInt(action.account),
  );
  return log ? BigInt(log.topics[3] as Hex) : null;
}

/**
 * Decode an action's stored transactions as its kind is decoded: a contract call from the
 * signature stored with it, every other kind with the strict decoder.
 */
export function decodeAction(profile: ChainProfile, a: PendingAction): DecodedStep[] {
  if (a.kind === "call") return a.steps.map((s) => decodeContractCall(s, a.summary.signature));
  return a.steps.map((s) => decodeStep(profile, s));
}

/** JSON with object keys sorted and bigints as strings, so field order never matters. */
const canonical = (x: unknown): string =>
  JSON.stringify(x, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v && typeof v === "object" && !Array.isArray(v))
      return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    return v;
  });
const sameDecoded = (a: DecodedStep, b: DecodedStep) => canonical(a) === canonical(b);

/**
 * Sign and send an approved action. Only the approve route and the Autopilot runner call this.
 * The action is reloaded from the store, re-decoded, re-simulated and re-evaluated, and the sign
 * gate (Property 4) must pass before any step is signed.
 */
export async function execute(
  app: App,
  id: string,
  approver: "owner" | "autopilot",
): Promise<PendingAction> {
  let action = app.store.getAction(id);
  if (!action) throw new AppError("BadRequest", `no action ${id}`);
  const expected = approver === "owner" ? "approved" : "auto_approved";
  if (action.status !== expected)
    throw new AppError("BadRequest", `action ${id} is ${action.status}, not ${expected}`);
  const source = approver === "owner" ? "ui" : "autopilot";
  const refuse = (reason: string, violations = action?.policy.violations ?? []) => {
    action = app.saveAction({
      ...(action as PendingAction),
      status: "refused_by_policy",
      policy: { ok: false, violations },
    });
    app.log("action.refused", source, { reason, violations }, { actionId: id });
    return action;
  };

  const { client, profile } = await app.activeChain();
  if (profile.id !== action.profileId)
    return refuse("the active chain changed since the action was prepared");

  // Re-decode from the stored transactions; they must still decode to what was shown.
  let decoded: DecodedStep[];
  try {
    decoded = decodeAction(profile, action);
  } catch (e) {
    return refuse(app.errorText(e));
  }
  if (
    decoded.length !== action.decoded.length ||
    decoded.some((d, i) => !sameDecoded(d, action?.decoded[i] as DecodedStep))
  ) {
    return refuse("steps decode differently than when prepared");
  }

  const sim = await simulateBundle(
    client,
    profile,
    action.account,
    action.steps,
    spendersFor(action, profile),
  );
  const { result: recheck, spentUsd, depositUsd } = await policyCheck(app, action, sim);
  const policy = app.policy();
  const gate = signGate({
    approver,
    approvalMode: policy.approvalMode,
    paused: policy.paused,
    wallet: app.wallet.state,
    now: Date.now(),
    expiresAt: action.expiresAt,
    simOk: sim.ok,
    violations: recheck.violations,
    keystoreForkOnly: app.wallet.keystore().forkOnly,
    profileFork: profile.fork,
    // The owner may have switched keystores while the action waited.
    signerMatches: app.wallet.signerAddress()?.toLowerCase() === action.account.toLowerCase(),
  });
  const allowed =
    approver === "owner" ? ownerMayApprove(recheck) : autopilotMayApprove(policy, recheck);
  if (!gate.ok || !allowed) {
    return refuse(gate.ok ? "policy re-check failed" : gate.reason, recheck.violations);
  }
  // A contract call may move any token, so the owner approved its simulated changes as shown.
  // If they are now worse for the account, beyond the slippage allowed, do not sign.
  if (action.kind === "call") {
    const worse = worseThanApproved(action.sim, sim, policy.maxSlippageBps);
    if (worse)
      return refuse(`the call changed since you approved it: ${worse}`, recheck.violations);
  }

  action = app.saveAction({ ...action, sim, policy: recheck, status: "signing" });
  const hashes: Hex[] = [];
  let lastReceipt: TransactionReceipt | null = null;
  try {
    for (const [i, step] of action.steps.entries()) {
      const nonce = await client.getTransactionCount({
        address: action.account,
        blockTag: "pending",
      });
      const fees = await client.estimateFeesPerGas();
      const estimate = await client.estimateGas({
        account: action.account,
        to: step.to,
        data: step.data,
        value: step.value,
      });
      const raw = await app.wallet.signTransaction(profile, {
        type: "eip1559",
        chainId: profile.chainId,
        nonce,
        to: step.to,
        data: step.data,
        value: step.value,
        gas: (estimate * 12n) / 10n,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      });
      const hash = await client.sendRawTransaction({ serializedTransaction: raw });
      hashes.push(hash);
      const last = i === action.steps.length - 1;
      action = app.saveAction({ ...action, status: "submitted", txHashes: [...hashes] });
      app.log(
        "action.submitted",
        source,
        {
          step: i + 1,
          of: action.steps.length,
          explorer: `${profile.explorer}/tx/${hash}`,
          ...(last && depositUsd ? { depositUsd } : {}),
        },
        { actionId: id, txHash: hash, ...(last && spentUsd > 0 ? { usdOut: spentUsd } : {}) },
      );
      const receipt = await client.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      if (receipt.status !== "success")
        throw new AppError("UpstreamError", `step ${i + 1} reverted onchain`);
      lastReceipt = receipt;
    }
  } catch (e) {
    action = app.saveAction({ ...action, status: "failed", txHashes: hashes });
    app.log(
      "action.failed",
      "daemon",
      { reason: app.errorText(e) },
      { actionId: id, txHash: hashes.at(-1) },
    );
    return action;
  }
  const minted = lastReceipt ? mintedV4Id(action, lastReceipt) : null;
  if (minted !== null) saveV4Ids(app, profile.id, action.account, [minted]);
  action = app.saveAction({ ...action, status: "confirmed", txHashes: hashes });
  app.log(
    "action.confirmed",
    "daemon",
    { explorer: `${profile.explorer}/tx/${hashes.at(-1)}` },
    { actionId: id, txHash: hashes.at(-1) },
  );
  return action;
}
