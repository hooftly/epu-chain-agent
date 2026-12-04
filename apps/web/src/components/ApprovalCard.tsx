import type { DecodedStep } from "@epu-chain/shared";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import { useState } from "react";
import { api, type ChainView, type PendingAction } from "../api.ts";
import {
  countdown,
  MAX_UINT160,
  quotedBy,
  routeText,
  SAFETY,
  short,
  toBig,
  units,
  usd,
  VIOLATIONS,
} from "../format.ts";
import { useApp } from "../state.tsx";
import { Badge, Button, ErrorText, PasswordForm, useTick } from "./ui.tsx";

const ZERO = "0x0000000000000000000000000000000000000000";

const STATUS: Record<
  string,
  { label: string; tone: "neutral" | "good" | "warn" | "bad" | "info" }
> = {
  prepared: { label: "Prepared", tone: "neutral" },
  awaiting_approval: { label: "Awaiting your approval", tone: "warn" },
  approved: { label: "Approved", tone: "info" },
  auto_approved: { label: "Approved by Autopilot", tone: "info" },
  signing: { label: "Signing", tone: "info" },
  submitted: { label: "Submitted", tone: "info" },
  confirmed: { label: "Confirmed", tone: "good" },
  failed: { label: "Failed", tone: "bad" },
  rejected: { label: "Rejected", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
  refused_by_policy: { label: "Refused by policy", tone: "bad" },
};

/** Symbol and decimals for an address this action touches. */
function tokenInfo(a: PendingAction, chain: ChainView | undefined, address: string) {
  const s = a.summary;
  const lc = address.toLowerCase();
  if (lc === s.tokenIn.toLowerCase()) return { symbol: s.symbolIn, decimals: s.decimalsIn };
  if (lc === s.tokenOut.toLowerCase()) return { symbol: s.symbolOut, decimals: s.decimalsOut };
  if (lc === ZERO) return { symbol: chain?.nativeSymbol ?? "ETH", decimals: 18 };
  return { symbol: short(address), decimals: 0 };
}

function allowance(amount: unknown, decimals: number, symbol: string): string {
  const n = toBig(amount);
  if (n >= MAX_UINT160) return `an unlimited amount of ${symbol}`;
  return `${units(n, decimals)} ${symbol}`;
}

/** One decoded transaction step, in plain words. */
export function describeStep(
  d: DecodedStep,
  a: PendingAction,
  chain: ChainView | undefined,
): string {
  const native = chain?.nativeSymbol ?? "ETH";
  switch (d.kind) {
    case "erc20Approve": {
      const t = tokenInfo(a, chain, d.token);
      return `Allow ${short(d.spender)} to move ${allowance(d.amount, t.decimals, t.symbol)} from your account.`;
    }
    case "permit2Approve": {
      const t = tokenInfo(a, chain, d.token);
      const until = new Date(d.expiration * 1000).toLocaleString();
      return `Through Permit2, let the Uniswap router ${short(d.spender)} spend ${allowance(d.amount, t.decimals, t.symbol)} until ${until}.`;
    }
    case "routerExecute": {
      const value = toBig(d.value);
      const deadline = new Date(Number(toBig(d.deadline)) * 1000).toLocaleTimeString();
      return `Run the swap on the Uniswap router ${short(d.router)}${value > 0n ? `, sending ${units(value, 18)} ${native}` : ""}; it reverts if not mined by ${deadline}.`;
    }
    case "wrap":
      return `Wrap ${units(d.amount, 18)} ${native} into W${native}.`;
    case "unwrap":
      return `Unwrap ${units(d.amount, 18)} W${native} into ${native}.`;
  }
}

export function ApprovalCard({ action, compact }: { action: PendingAction; compact?: boolean }) {
  const { status, chains } = useApp();
  const now = useTick(1000);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [askPassword, setAskPassword] = useState(false);
  const a = action;
  const s = a.summary;
  const chain = chains.find((c) => c.id === a.profileId);
  const st = STATUS[a.status] ?? { label: a.status, tone: "neutral" as const };
  const waiting = a.status === "awaiting_approval";
  const blocked = a.policy.violations.some((v) => SAFETY.has(v));
  const remaining = a.expiresAt - now;
  const router = a.decoded.find((d) => d.kind === "routerExecute");
  const routerMatches =
    router && chain ? router.router.toLowerCase() === chain.router.address.toLowerCase() : null;
  const locked = status?.wallet !== "unlocked";

  const approve = async (password?: string) => {
    setBusy("approve");
    setError(null);
    try {
      await api.approve(a.id, password);
      setAskPassword(false);
    } catch (e) {
      setError(e);
      throw e;
    } finally {
      setBusy(null);
    }
  };

  const deltas = Object.entries(a.sim.deltas).map(([token, amount]) => {
    const t = tokenInfo(a, chain, token);
    const n = toBig(amount);
    return {
      token,
      symbol: t.symbol,
      text: units(n, t.decimals),
      sign: n > 0n ? 1 : n < 0n ? -1 : 0,
    };
  });

  return (
    <section className={`approval ${waiting ? "approval-live" : ""}`} aria-label="Pending action">
      <header className="approval-head">
        <div className="approval-title">
          <span>{s.side === "exactIn" ? "Swap" : "Buy"}</span>
          <strong>
            {units(s.amountIn, s.decimalsIn)} {s.symbolIn}
          </strong>
          <ArrowRight size={14} />
          <strong>
            {units(s.amountOut, s.decimalsOut)} {s.symbolOut}
          </strong>
        </div>
        <div className="approval-badges">
          {chain?.fork ? <Badge tone="fork">fork</Badge> : null}
          <Badge tone={st.tone}>{st.label}</Badge>
          {waiting ? (
            <Badge tone={remaining < 30_000 ? "bad" : "neutral"}>
              expires {countdown(remaining)}
            </Badge>
          ) : null}
        </div>
      </header>

      <dl className="kv">
        <dt>Minimum received</dt>
        <dd>
          {units(s.minimumOut, s.decimalsOut)} {s.symbolOut}
        </dd>
        {s.priceImpactPct !== null ? (
          <>
            <dt>Price impact</dt>
            <dd>{s.priceImpactPct}%</dd>
          </>
        ) : null}
        {s.gasFeeUsd ? (
          <>
            <dt>Network fee (quoted)</dt>
            <dd>{usd(Number(s.gasFeeUsd))}</dd>
          </>
        ) : null}
        {s.route && !compact ? (
          <>
            <dt>Route</dt>
            <dd title={s.route}>{routeText(s.route)}</dd>
          </>
        ) : null}
        <dt>Quoted by</dt>
        <dd>{quotedBy(s.source)}</dd>
        <dt>Chain</dt>
        <dd>{chain ? `${chain.name} (${chain.chainId})` : a.profileId}</dd>
        {router && !compact ? (
          <>
            <dt>Router</dt>
            <dd className="mono small">
              {short(router.router)} · Universal Router {chain?.router.version ?? ""}{" "}
              {routerMatches === false ? <Badge tone="bad">not the profile's router</Badge> : null}
            </dd>
          </>
        ) : null}
      </dl>

      {!compact ? (
        <ol className="steps">
          {a.decoded.map((d, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are fixed for an action.
            <li key={i}>{describeStep(d, a, chain)}</li>
          ))}
        </ol>
      ) : null}

      <div className="sim">
        <div className="sim-head">
          {a.sim.ok ? (
            <CheckCircle2 size={14} className="good" />
          ) : (
            <XCircle size={14} className="bad" />
          )}
          <span>
            Simulation at block {String(a.sim.blockNumber)}:{" "}
            {a.sim.ok ? "passed" : `failed (${a.sim.revertReason ?? "reverted"})`}
          </span>
        </div>
        {a.sim.ok ? (
          <ul className="deltas">
            {deltas.map((d) => (
              <li key={d.token} className={d.sign > 0 ? "good" : d.sign < 0 ? "bad" : ""}>
                {d.sign > 0 ? "+" : ""}
                {d.text} {d.symbol}
              </li>
            ))}
            <li className="muted small">gas not included</li>
          </ul>
        ) : null}
        {a.sim.foreignApprovals.length ? (
          <div className="bad small">
            Approvals to unknown spenders:{" "}
            {a.sim.foreignApprovals.map((f) => short(f.spender)).join(", ")}
          </div>
        ) : null}
      </div>

      {a.policy.violations.length ? (
        <ul className="violations">
          {a.policy.violations.map((v) => (
            <li key={v} className={SAFETY.has(v) ? "bad" : "warn"}>
              {SAFETY.has(v) ? <ShieldAlert size={14} /> : <AlertTriangle size={14} />}
              <span>
                {VIOLATIONS[v] ?? v}
                {SAFETY.has(v) ? " This cannot be approved." : " You can still approve it by hand."}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="policy-ok small">
          <CheckCircle2 size={14} className="good" /> Within your policy
        </div>
      )}

      {a.txHashes.length ? (
        <div className="txs small">
          {a.txHashes.map((h) =>
            chain && !chain.fork ? (
              <a key={h} href={`${chain.explorer}/tx/${h}`} target="_blank" rel="noreferrer">
                {short(h)} <ExternalLink size={12} />
              </a>
            ) : (
              <span key={h} className="mono">
                {short(h)}
              </span>
            ),
          )}
        </div>
      ) : null}

      {waiting ? (
        <div className="approval-actions">
          {askPassword ? (
            <PasswordForm
              label="Wallet password"
              submit="Sign and send"
              action={(pw) => approve(pw)}
              onDone={() => setAskPassword(false)}
            />
          ) : (
            <>
              <Button
                variant="primary"
                busy={busy === "approve"}
                disabled={blocked || remaining <= 0}
                onClick={() =>
                  locked ? setAskPassword(true) : void approve().catch(() => undefined)
                }
              >
                Approve
              </Button>
              <Button
                variant="ghost"
                busy={busy === "reject"}
                onClick={async () => {
                  setBusy("reject");
                  setError(null);
                  try {
                    await api.reject(a.id);
                  } catch (e) {
                    setError(e);
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Reject
              </Button>
              {locked && !blocked ? (
                <span className="muted small">
                  Your wallet is locked; approving asks for the password.
                </span>
              ) : null}
            </>
          )}
          <ErrorText error={error} />
        </div>
      ) : null}
    </section>
  );
}
