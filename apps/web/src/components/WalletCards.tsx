import { short } from "../format.ts";
import { Badge } from "./ui.tsx";

type Data = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? "–" : String(v));

/** Balances of any address, from get_balance. */
function Balances({ data }: { data: Data }) {
  const rows = (data.balances as { token: string; balance: string }[] | undefined) ?? [];
  return (
    <div className="card-body">
      <div className="muted small">
        {data.ensName ? `${str(data.ensName)} · ` : ""}
        <span className="mono">{short(str(data.address))}</span>
        {data.fork ? (
          <>
            {" "}
            <Badge tone="fork">fork</Badge>
          </>
        ) : null}{" "}
        · block {str(data.blockNumber)}
      </div>
      {rows.length ? (
        <table className="data-table">
          <tbody>
            {rows.map((r) => (
              <tr key={r.token}>
                <td>{r.token}</td>
                <td className="num">{r.balance}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="muted small">No balances among the tokens read.</div>
      )}
    </div>
  );
}

/** A view call's result, from read_contract. */
function ContractRead({ data }: { data: Data }) {
  const result = data.result;
  return (
    <div className="card-body">
      <div className="mono small">
        {str(data.function)} on {short(str(data.address))}
      </div>
      <div className="mono call-result">
        {Array.isArray(result)
          ? result.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: return values are positional.
              <div key={i}>{r}</div>
            ))
          : str(result)}
      </div>
      <div className="muted small">block {str(data.blockNumber)}</div>
    </div>
  );
}

/** A transaction and its token transfers, from get_transaction. */
function Transaction({ data }: { data: Data }) {
  const transfers =
    (data.transfers as { token: string; from: string; to: string; amount: string }[] | undefined) ??
    [];
  const status = str(data.status);
  return (
    <div className="card-body">
      <dl className="kv">
        <dt>Status</dt>
        <dd>
          <Badge tone={status === "success" ? "good" : status === "pending" ? "info" : "bad"}>
            {status}
          </Badge>
        </dd>
        <dt>From → to</dt>
        <dd className="mono small">
          {short(str(data.from))} → {data.to ? short(str(data.to)) : "contract creation"}
        </dd>
        <dt>Value</dt>
        <dd>{str(data.value)}</dd>
        <dt>Fee</dt>
        <dd>{str(data.fee)}</dd>
        <dt>Block</dt>
        <dd>{str(data.blockNumber)}</dd>
      </dl>
      {transfers.length ? (
        <table className="data-table">
          <tbody>
            {transfers.map((t, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: transfers are in log order.
              <tr key={i}>
                <td className="mono small">
                  {short(t.from)} → {short(t.to)}
                </td>
                <td className="num">
                  {t.amount} {t.token.startsWith("0x") ? short(t.token) : t.token}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

/** An ENS lookup, from resolve_name. */
function Name({ data }: { data: Data }) {
  return (
    <div className="card-body">
      <strong>{str(data.name ?? "no primary name")}</strong>{" "}
      <span className="mono small">{str(data.address)}</span>{" "}
      {data.isContract ? <Badge tone="info">contract</Badge> : null}
    </div>
  );
}

/** Allowances above zero, from get_allowances. */
function Allowances({ data }: { data: Data }) {
  const rows =
    (data.allowances as
      | {
          token: string;
          spender: string;
          spenderName: string | null;
          via: string;
          amount: string;
          expired: boolean;
        }[]
      | undefined) ?? [];
  if (!rows.length) return <div className="card-body muted small">No allowances above zero.</div>;
  return (
    <div className="card-body">
      <table className="data-table">
        <tbody>
          {rows.map((r) => (
            <tr key={`${r.token}-${r.spender}-${r.via}`}>
              <td>{r.token}</td>
              <td className="small">
                {r.spenderName ?? <span className="mono">{short(r.spender)}</span>}
                {r.via === "permit2" ? <span className="muted"> · Permit2</span> : null}
              </td>
              <td className="num">
                {r.amount} {r.expired ? <Badge tone="neutral">expired</Badge> : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const WALLET_CARDS: Record<string, (p: { data: Data }) => React.ReactNode> = {
  get_balance: Balances,
  read_contract: ContractRead,
  get_transaction: Transaction,
  resolve_name: Name,
  get_allowances: Allowances,
};
