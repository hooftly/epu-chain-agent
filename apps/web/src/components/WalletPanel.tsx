import { ArrowRight, Copy, Lock, LockOpen, Pause, Play, RefreshCw, ShieldOff } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type PendingAction, type Portfolio } from "../api.ts";
import { short, usd } from "../format.ts";
import { portfolioFrom, useApp, useEvents } from "../state.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { Badge, Button, Empty, ErrorText, PasswordForm } from "./ui.tsx";

/** Holdings listed in the panel; the rest are on the Portfolio page. */
const PANEL_HOLDINGS = 6;

const WALLET = {
  sealed: { label: "Sealed", tone: "neutral" as const, icon: ShieldOff },
  locked: { label: "Locked", tone: "warn" as const, icon: Lock },
  unlocked: { label: "Unlocked", tone: "good" as const, icon: LockOpen },
};

export function WalletPanel() {
  const { status, activeChain, refresh, view, setView } = useApp();
  const [pending, setPending] = useState<PendingAction[]>([]);
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null);
  const [portfolioError, setPortfolioError] = useState<unknown>(null);
  const [loadingPortfolio, setLoadingPortfolio] = useState(false);
  const [prompt, setPrompt] = useState<"unlock" | "resume" | "autopilot" | null>(null);
  const [minutes, setMinutes] = useState(30);
  const [error, setError] = useState<unknown>(null);

  const loadPending = useCallback(() => {
    api
      .actions(["awaiting_approval"])
      .then(setPending)
      .catch(() => undefined);
  }, []);
  const loadPortfolio = useCallback(() => {
    setLoadingPortfolio(true);
    setPortfolioError(null);
    api
      .portfolio()
      .then(setPortfolio)
      .catch((e) => setPortfolioError(e))
      .finally(() => setLoadingPortfolio(false));
  }, []);

  useEffect(loadPending, [loadPending]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the chain changes.
  useEffect(loadPortfolio, [status?.activeProfile?.id, status?.account]);
  useEvents(
    (e) => e.type === "action",
    (e) => {
      loadPending();
      if (e.type === "action" && e.action.status === "confirmed") loadPortfolio();
    },
  );

  if (!status) return null;
  const w = WALLET[status.wallet];
  const autopilot = status.approvalMode === "autopilot";

  const setMode = async (mode: "ask" | "autopilot", password?: string) => {
    const policy = await api.policy();
    await api.setPolicy({ ...policy, approvalMode: mode }, password);
    await refresh();
  };

  return (
    <aside className="panel" aria-label="Wallet">
      <section className="panel-section">
        <div className="panel-row">
          <Badge tone={w.tone}>
            <w.icon size={12} /> {w.label}
          </Badge>
          {activeChain ? (
            <span className="muted small">
              {activeChain.name} {activeChain.fork ? <Badge tone="fork">fork</Badge> : null}
            </span>
          ) : null}
        </div>
        {status.account ? (
          <button
            type="button"
            className="address"
            title="Copy address"
            onClick={() => navigator.clipboard?.writeText(status.account ?? "")}
          >
            <span className="mono">{short(status.account)}</span>
            <Copy size={12} />
          </button>
        ) : null}
        {status.wallet === "unlocked" ? (
          <Button
            onClick={async () => {
              setError(null);
              try {
                await api.lock();
                await refresh();
              } catch (e) {
                setError(e);
              }
            }}
          >
            <Lock size={14} /> Lock
          </Button>
        ) : prompt === "unlock" ? (
          <>
            <label className="inline-label">
              Unlock for
              <input
                type="number"
                min={1}
                max={1440}
                value={minutes}
                onChange={(e) => setMinutes(Math.max(1, Number(e.target.value) || 1))}
              />
              minutes
            </label>
            <PasswordForm
              submit="Unlock"
              action={async (pw) => {
                await api.unlock(pw, minutes);
                await refresh();
              }}
              onDone={() => setPrompt(null)}
            />
          </>
        ) : (
          <Button onClick={() => setPrompt("unlock")}>
            <LockOpen size={14} /> Unlock for agent actions
          </Button>
        )}
      </section>

      <section className="panel-section">
        <h3>Approvals</h3>
        <div className="segmented">
          <button
            type="button"
            aria-pressed={!autopilot}
            onClick={() => {
              setError(null);
              setMode("ask").catch(setError);
            }}
          >
            Ask every time
          </button>
          <button
            type="button"
            aria-pressed={autopilot}
            onClick={() => !autopilot && setPrompt("autopilot")}
          >
            Autopilot
          </button>
        </div>
        {prompt === "autopilot" ? (
          <>
            <p className="muted small">
              Autopilot signs actions within your limits while the wallet is unlocked. Confirm with
              your password.
            </p>
            <PasswordForm
              submit="Turn on"
              action={(pw) => setMode("autopilot", pw)}
              onDone={() => setPrompt(null)}
            />
          </>
        ) : null}
        {autopilot ? (
          status.paused ? (
            prompt === "resume" ? (
              <PasswordForm
                submit="Resume"
                action={async (pw) => {
                  await api.resume(pw);
                  await refresh();
                }}
                onDone={() => setPrompt(null)}
              />
            ) : (
              <div className="panel-row">
                <Badge tone="warn">Paused</Badge>
                <Button onClick={() => setPrompt("resume")}>
                  <Play size={14} /> Resume
                </Button>
              </div>
            )
          ) : (
            <Button
              variant="danger"
              onClick={async () => {
                setError(null);
                try {
                  await api.pause();
                  await refresh();
                } catch (e) {
                  setError(e);
                }
              }}
            >
              <Pause size={14} /> Pause Autopilot
            </Button>
          )
        ) : null}
        <ErrorText error={error} />
      </section>

      <section className="panel-section">
        <h3>
          Pending approvals {pending.length ? <Badge tone="warn">{pending.length}</Badge> : null}
        </h3>
        {pending.length === 0 ? <Empty>Nothing waiting.</Empty> : null}
        {pending.map((a) => (
          <ApprovalCard key={a.id} action={a} compact />
        ))}
      </section>

      <section className="panel-section">
        <div className="panel-row">
          <h3>Portfolio</h3>
          <button
            type="button"
            className="icon-btn"
            aria-label="Refresh portfolio"
            onClick={loadPortfolio}
          >
            <RefreshCw size={14} className={loadingPortfolio ? "spin" : ""} />
          </button>
        </div>
        {portfolio ? (
          <>
            <div className="big-number">{usd(portfolio.totalUsd)}</div>
            <ul className="holdings">
              {portfolio.holdings.slice(0, PANEL_HOLDINGS).map((h) => (
                <li key={h.address}>
                  <span>{h.symbol}</span>
                  <span className="muted">{usd(h.valueUsd)}</span>
                </li>
              ))}
            </ul>
            {portfolio.holdings.length > PANEL_HOLDINGS ? (
              <button
                type="button"
                className="link-btn view-all"
                onClick={() => setView(portfolioFrom(view))}
              >
                View all {portfolio.holdings.length} assets <ArrowRight size={13} />
              </button>
            ) : null}
            <div className="muted small">at block {portfolio.blockNumber}</div>
          </>
        ) : portfolioError ? (
          <ErrorText error={portfolioError} />
        ) : (
          <div className="muted small">Loading…</div>
        )}
      </section>
    </aside>
  );
}
