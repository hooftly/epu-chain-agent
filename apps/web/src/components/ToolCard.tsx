import { ChevronRight, Wrench } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type ChartSpec,
  type PendingAction,
  type Portfolio,
  type Positions,
  type ToolRecord,
} from "../api.ts";
import { num, routeText, usd } from "../format.ts";
import { useEvents } from "../state.tsx";
import { ApprovalCard } from "./ApprovalCard.tsx";
import { ChartView } from "./ChartView.tsx";
import { PositionsCard } from "./Positions.tsx";
import { Badge } from "./ui.tsx";
import { WALLET_CARDS } from "./WalletCards.tsx";

interface QuoteData {
  chain: string;
  side: string;
  tokenIn: { symbol: string };
  tokenOut: { symbol: string };
  amountIn: string;
  amountOut: string;
  minimumOut: string;
  slippageBps: number;
  priceImpactPct: number | null;
  gasFeeUsd: string | null;
  route: string | null;
  /** Null for the direct route, which reads allowances only when it prepares the swap. */
  needsPermit: boolean | null;
  quotedAtBlock: string;
  source: string;
}

interface HistoryData {
  base: string;
  quote: string;
  window: string;
  samples: { block: string; timestamp: number; price: number }[];
  source: string;
  fromBlock: string;
  toBlock: string;
}

const LABELS: Record<string, string> = {
  get_status: "Checked wallet status",
  list_chains: "Listed chains",
  get_portfolio: "Read portfolio",
  find_token: "Looked up a token",
  find_pools: "Found pools",
  get_quote: "Got a quote",
  get_price_history: "Read price history",
  show_chart: "Drew a chart",
  get_pending_action: "Checked an action",
  list_activity: "Read activity",
  prepare_swap: "Prepared a swap",
  get_balance: "Read a balance",
  read_contract: "Read a contract",
  get_transaction: "Read a transaction",
  resolve_name: "Looked up a name",
  get_allowances: "Read allowances",
  prepare_send: "Prepared a send",
  prepare_contract_call: "Prepared a contract call",
  prepare_revoke: "Prepared a revoke",
  prepare_wrap: "Prepared a wrap",
  get_positions: "Read liquidity positions",
  check_pool: "Checked a pool against the market",
  prepare_open_position: "Prepared a new position",
  prepare_add_liquidity: "Prepared adding liquidity",
  prepare_remove_liquidity: "Prepared removing liquidity",
  prepare_collect_fees: "Prepared collecting fees",
  prepare_rebalance_position: "Prepared a rebalance",
  pause_autopilot: "Paused Autopilot",
};

/** Tools whose result is a Pending Action, drawn as its live approval card. */
const ACTION_TOOLS = new Set([
  "prepare_swap",
  "prepare_send",
  "prepare_contract_call",
  "prepare_revoke",
  "prepare_wrap",
  "prepare_open_position",
  "prepare_add_liquidity",
  "prepare_remove_liquidity",
  "prepare_collect_fees",
  "prepare_rebalance_position",
  "get_pending_action",
]);

export function PortfolioTable({ data }: { data: Portfolio }) {
  return (
    <div className="card-body">
      <div className="portfolio-total">
        <span className="muted">Total</span>
        <strong>{usd(data.totalUsd)}</strong>
        {data.fork ? <Badge tone="fork">fork</Badge> : null}
      </div>
      <table className="data-table">
        <thead>
          <tr>
            <th>Token</th>
            <th className="num">Amount</th>
            <th className="num">Price</th>
            <th className="num">Value</th>
          </tr>
        </thead>
        <tbody>
          {data.holdings.map((h) => (
            <tr key={h.address}>
              <td>{h.symbol}</td>
              <td className="num">{num(Number(h.amount), 8)}</td>
              <td className="num">{usd(h.priceUsd)}</td>
              <td className="num">{usd(h.valueUsd)}</td>
            </tr>
          ))}
          {data.holdings.length === 0 ? (
            <tr>
              <td colSpan={4} className="muted">
                No balances on {data.chainName}.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <div className="chart-source">{data.priceSource}</div>
    </div>
  );
}

function QuoteCard({ data }: { data: QuoteData }) {
  return (
    <div className="card-body">
      <div className="quote-line">
        <strong>
          {num(Number(data.amountIn), 8)} {data.tokenIn.symbol}
        </strong>
        <ChevronRight size={14} />
        <strong>
          {num(Number(data.amountOut), 8)} {data.tokenOut.symbol}
        </strong>
      </div>
      <dl className="kv">
        <dt>Minimum after {data.slippageBps / 100}% slippage</dt>
        <dd>
          {num(Number(data.minimumOut), 8)} {data.tokenOut.symbol}
        </dd>
        {data.priceImpactPct !== null ? (
          <>
            <dt>Price impact</dt>
            <dd>{data.priceImpactPct}%</dd>
          </>
        ) : null}
        {data.gasFeeUsd ? (
          <>
            <dt>Network fee</dt>
            <dd>{usd(Number(data.gasFeeUsd))}</dd>
          </>
        ) : null}
        {data.route ? (
          <>
            <dt>Route</dt>
            <dd title={data.route}>{routeText(data.route)}</dd>
          </>
        ) : null}
        {data.needsPermit ? (
          <>
            <dt>Approval</dt>
            <dd>A token approval is needed first</dd>
          </>
        ) : null}
      </dl>
      <div className="chart-source">
        {data.source} · block {data.quotedAtBlock} · a quote only; nothing was prepared
      </div>
    </div>
  );
}

/** Follow the live Pending Action a tool result refers to. */
function LiveAction({ id }: { id: string }) {
  const [action, setAction] = useState<PendingAction | null>(null);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    api
      .action(id)
      .then(setAction)
      .catch(() => setMissing(true));
  }, [id]);
  useEvents(
    (e) => e.type === "action" && e.action.id === id,
    (e) => {
      if (e.type === "action") setAction(e.action);
    },
  );
  if (missing) return <div className="card-body muted">This action is no longer available.</div>;
  if (!action) return <div className="card-body muted">Loading action…</div>;
  return <ApprovalCard action={action} />;
}

function historySpec(d: HistoryData): ChartSpec {
  const last = d.samples.at(-1);
  return {
    kind: "price_history",
    title: `${d.base} in ${d.quote}, ${d.window}`,
    source: d.source,
    range: {
      fromBlock: BigInt(d.fromBlock),
      toBlock: BigInt(d.toBlock),
      ...(d.samples[0] ? { from: d.samples[0].timestamp * 1000 } : {}),
      ...(last ? { to: last.timestamp * 1000 } : {}),
    },
    series: [
      {
        name: `${d.base}/${d.quote}`,
        points: d.samples.map((s) => ({ x: s.timestamp * 1000, y: s.price })),
      },
    ],
    marks: last ? [{ label: "latest", y: last.price }] : [],
  };
}

/** A tool call, drawn from the daemon's own record of its result. */
export function ToolCard({ record }: { record: ToolRecord }) {
  const [open, setOpen] = useState(false);
  const label = LABELS[record.tool] ?? record.tool;
  const ms = record.finishedAt - record.startedAt;
  const data = record.data as Record<string, unknown> | null;

  let body: React.ReactNode = null;
  if (record.status === "error") {
    body = <div className="card-body error-text">{record.error ?? "The tool failed."}</div>;
  } else if (record.tool === "get_portfolio" && data) {
    body = <PortfolioTable data={data as unknown as Portfolio} />;
  } else if (record.tool === "get_positions" && data) {
    body = <PositionsCard data={data as unknown as Positions} />;
  } else if (record.tool === "get_quote" && data) {
    body = <QuoteCard data={data as unknown as QuoteData} />;
  } else if (record.tool === "show_chart" && data) {
    body = <ChartView spec={data as unknown as ChartSpec} />;
  } else if (record.tool === "get_price_history" && data) {
    body = <ChartView spec={historySpec(data as unknown as HistoryData)} />;
  } else if (ACTION_TOOLS.has(record.tool) && data?.id) {
    body = <LiveAction id={String(data.id)} />;
  } else if (WALLET_CARDS[record.tool] && data) {
    const Card = WALLET_CARDS[record.tool] as (p: {
      data: Record<string, unknown>;
    }) => React.ReactNode;
    body = <Card data={data} />;
  }

  return (
    <div className={`tool-card ${record.status === "error" ? "tool-error" : ""}`}>
      <button type="button" className="tool-head" onClick={() => setOpen((o) => !o)}>
        <Wrench size={13} />
        <span>{label}</span>
        <span className="muted small">{record.tool}</span>
        <span className="spacer" />
        <span className="muted small">{ms} ms</span>
        <ChevronRight size={14} className={open ? "rot" : ""} />
      </button>
      {body}
      {open ? (
        <pre className="tool-raw">
          {JSON.stringify({ input: record.input, data: record.data }, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}
