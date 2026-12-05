import { ArrowLeft, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type Portfolio, type Positions } from "../api.ts";
import { pctText, sharePct, tokenAmount, usd } from "../format.ts";
import { type Nav, useApp, useEvents } from "../state.tsx";
import { PositionsSection } from "./Positions.tsx";
import { Badge, Empty, ErrorText } from "./ui.tsx";

/** Every holding the portfolio read returns, with its share of the total (Req 22). */
export function PortfolioView({ back }: { back: Nav | null }) {
  const { status, setView } = useApp();
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null);
  const [positions, setPositions] = useState<Positions | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([
      api.portfolio().then(setPortfolio),
      // Positions are their own read, so a failure there leaves the holdings on screen.
      api
        .positions()
        .then(setPositions)
        .catch(() => setPositions(null)),
    ])
      .catch(setError)
      .finally(() => setLoading(false));
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: reload when the chain or account changes.
  useEffect(load, [status?.activeProfile?.id, status?.account]);
  useEvents((e) => e.type === "action" && e.action.status === "confirmed", load);

  const [native, ...tokens] = portfolio?.tracked ?? [];

  return (
    <div className="page portfolio-page">
      {back ? (
        <button type="button" className="link-btn back-link" onClick={() => setView(back)}>
          <ArrowLeft size={13} /> Back
        </button>
      ) : null}
      <div className="page-head">
        <h2>Portfolio</h2>
        <button type="button" className="icon-btn" aria-label="Reload portfolio" onClick={load}>
          <RefreshCw size={14} className={loading ? "spin" : ""} />
        </button>
      </div>
      <ErrorText error={error} />
      {portfolio ? (
        <>
          <div className="portfolio-summary">
            <div className="big-number">{usd(portfolio.totalUsd)}</div>
            <div className="muted small">
              {portfolio.chainName} {portfolio.fork ? <Badge tone="fork">fork</Badge> : null} ·{" "}
              {portfolio.holdings.length} {portfolio.holdings.length === 1 ? "asset" : "assets"} ·
              block {portfolio.blockNumber}
            </div>
            {portfolio.positionsUsd ? (
              <div className="muted small">
                Wallet {usd(portfolio.walletUsd)} · Liquidity positions{" "}
                {usd(portfolio.positionsUsd)}
              </div>
            ) : null}
          </div>
          {portfolio.holdings.length === 0 ? (
            <Empty>No balances on {portfolio.chainName}.</Empty>
          ) : (
            <table className="data-table portfolio-table">
              <thead>
                <tr>
                  <th>Token</th>
                  <th className="num">Amount</th>
                  <th className="num">Price</th>
                  <th className="num">Value</th>
                  <th className="share-col">Share</th>
                </tr>
              </thead>
              <tbody>
                {portfolio.holdings.map((h) => {
                  const pct = sharePct(h.valueUsd, portfolio.totalUsd);
                  return (
                    <tr key={h.address}>
                      <td className="token-cell">{h.symbol}</td>
                      <td className="num">
                        {tokenAmount(h.amount)} <span className="muted">{h.symbol}</span>
                      </td>
                      <td className="num">
                        {h.priceUsd === null ? (
                          <span className="muted">no price</span>
                        ) : (
                          usd(h.priceUsd)
                        )}
                      </td>
                      <td className="num">{usd(h.valueUsd)}</td>
                      <td className="share-col">
                        {pct === null ? (
                          <span className="muted">–</span>
                        ) : (
                          <span className="share">
                            <span className="share-track" aria-hidden="true">
                              <span
                                className="share-fill"
                                style={{ width: pct > 0 ? `max(2px, ${pct}%)` : 0 }}
                              />
                            </span>
                            <span className="share-pct">{pctText(pct)}</span>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {native ? (
            <p className="muted small tracked-note">
              {tokens.length
                ? `Counts ${native} and the ${tokens.length} tokens this app tracks on ${portfolio.chainName}: ${tokens.join(", ")}.`
                : `Counts only ${native} on ${portfolio.chainName}.`}{" "}
              Other tokens in this wallet are not shown.
            </p>
          ) : null}
          <div className="chart-source">Prices: {portfolio.priceSource}</div>
          {positions ? <PositionsSection data={positions} reload={load} /> : null}
        </>
      ) : !error ? (
        <div className="muted small">Loading…</div>
      ) : null}
    </div>
  );
}
