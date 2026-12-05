import { X } from "lucide-react";
import { useState } from "react";
import { api, type Positions, type PositionView } from "../api.ts";
import { num, tokenAmount, usd } from "../format.ts";
import { Badge, ErrorText } from "./ui.tsx";

/**
 * Where a position's range sits against the current price: the range as a band on a track, the
 * current price as a marker. The track spans both with some margin, so either can be seen.
 */
export function RangeBar({
  p,
}: {
  p: Pick<PositionView, "priceLower" | "priceUpper" | "price" | "inRange" | "base" | "quote">;
}) {
  const lo = Math.min(p.priceLower, p.price);
  const hi = Math.max(p.priceUpper, p.price);
  const pad = (hi - lo) * 0.15 || Math.abs(hi) * 0.05 || 1;
  const [min, max] = [lo - pad, hi + pad];
  const at = (v: number) => `${(((v - min) / (max - min)) * 100).toFixed(2)}%`;
  const width = (((p.priceUpper - p.priceLower) / (max - min)) * 100).toFixed(2);
  return (
    <div
      className="range-bar"
      role="img"
      aria-label={`Range ${num(p.priceLower)} to ${num(p.priceUpper)} ${p.quote} per ${p.base}; now ${num(p.price)}`}
    >
      <div className="range-track">
        <span
          className={`range-band ${p.inRange ? "in" : "out"}`}
          style={{ left: at(p.priceLower), width: `${width}%` }}
        />
        <span className="range-now" style={{ left: at(p.price) }} />
      </div>
      <div className="range-labels small">
        <span>{num(p.priceLower)}</span>
        <span className="muted">
          now {num(p.price)} {p.quote} per {p.base}
        </span>
        <span>{num(p.priceUpper)}</span>
      </div>
    </div>
  );
}

function PositionRow({ p, onRemove }: { p: PositionView; onRemove?: () => void }) {
  return (
    <li className="position">
      <div className="position-head">
        <strong>{p.pair}</strong>
        <Badge tone="neutral">
          {p.version} #{p.id}
        </Badge>
        <span className="muted small">{p.feePct}% fee</span>
        <Badge tone={p.inRange ? "good" : "warn"}>{p.inRange ? "in range" : "out of range"}</Badge>
        {p.hooks ? <Badge tone="warn">hooks</Badge> : null}
        <span className="position-value">{usd(p.valueUsd)}</span>
        {onRemove ? (
          <button
            type="button"
            className="icon-btn"
            aria-label={`Stop listing v4 position ${p.id}`}
            onClick={onRemove}
          >
            <X size={13} />
          </button>
        ) : null}
      </div>
      <RangeBar p={p} />
      <div className="position-amounts small">
        <span>
          {tokenAmount(p.amount0)} {p.token0.symbol} + {tokenAmount(p.amount1)} {p.token1.symbol}
        </span>
        <span className="muted">
          fees {tokenAmount(p.fees0)} {p.token0.symbol} + {tokenAmount(p.fees1)} {p.token1.symbol}
          {p.feesUsd !== null ? ` (${usd(p.feesUsd)})` : ""}
        </span>
      </div>
    </li>
  );
}

/** The account's liquidity positions on the Portfolio page (Req 24.4). */
export function PositionsSection({ data, reload }: { data: Positions; reload: () => void }) {
  const [id, setId] = useState("");
  const [error, setError] = useState<unknown>(null);
  const save = (ids: string[]) =>
    api
      .saveV4Positions(ids)
      .then(() => {
        setId("");
        setError(null);
        reload();
      })
      .catch(setError);
  const closed = data.closed.v3 + data.closed.v4;
  return (
    <section className="positions" aria-label="Liquidity positions">
      <div className="section-head">
        <h3>Liquidity positions</h3>
        <span className="muted small">{usd(data.totalUsd)} with fees</span>
      </div>
      {data.positions.length === 0 ? (
        <p className="muted small">No open positions.</p>
      ) : (
        <ul className="position-list">
          {data.positions.map((p) => (
            <PositionRow
              key={`${p.version}-${p.id}`}
              p={p}
              onRemove={
                p.version === "v4" && data.savedV4.includes(p.id)
                  ? () => save(data.savedV4.filter((x) => x !== p.id))
                  : undefined
              }
            />
          ))}
        </ul>
      )}
      {closed ? (
        <p className="muted small">
          {closed} closed {closed === 1 ? "position" : "positions"} with nothing left in{" "}
          {closed === 1 ? "it" : "them"}.
        </p>
      ) : null}
      {data.notOwned.length ? (
        <p className="warn small">
          Listed but no longer owned by this account: v4 #{data.notOwned.join(", #")}.
        </p>
      ) : null}
      <form
        className="v4-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (/^\d+$/.test(id.trim())) void save([...data.savedV4, id.trim()]);
        }}
      >
        <label className="small muted" htmlFor="v4-id">
          {data.note} Add a v4 position by ID:
        </label>
        <input
          id="v4-id"
          inputMode="numeric"
          placeholder="v4 position ID"
          value={id}
          onChange={(e) => setId(e.target.value)}
        />
        <button type="submit" className="btn" disabled={!/^\d+$/.test(id.trim())}>
          Add
        </button>
      </form>
      <ErrorText error={error} />
      {data.positions.length ? (
        <div className="chart-source">Position prices: {data.priceSource}</div>
      ) : null}
    </section>
  );
}

/** The get_positions result in the chat: the positions, read-only. */
export function PositionsCard({ data }: { data: Positions }) {
  return (
    <div className="card-body positions">
      {data.positions.length === 0 ? (
        <p className="muted small">No open positions.</p>
      ) : (
        <ul className="position-list">
          {data.positions.map((p) => (
            <PositionRow key={`${p.version}-${p.id}`} p={p} />
          ))}
        </ul>
      )}
      <div className="chart-source">
        {usd(data.totalUsd)} with fees · {data.priceSource}
      </div>
    </div>
  );
}
