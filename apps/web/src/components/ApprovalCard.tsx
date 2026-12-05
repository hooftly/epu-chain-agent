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
  num,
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
import { RangeBar } from "./Positions.tsx";
import { Badge, Button, ErrorText, PasswordForm, useTick } from "./ui.tsx";

const ZERO = "0x0000000000000000000000000000000000000000";

/** Violations about what the Policy lists, which "Always allow" adds. */
const LISTED = new Set([
  "chainNotAllowed",
  "contractNotAllowed",
  "tokenNotAllowed",
  "recipientNotSaved",
]);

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
  const lc = address.toLowerCase();
  const labelled = Object.entries(a.tokens ?? {}).find(([k]) => k.toLowerCase() === lc)?.[1];
  if (labelled) return labelled;
  if (a.kind === "swap") {
    // A swap's tokens were resolved by symbol or checked against the profile when it was quoted.
    const s = a.summary;
    if (lc === s.tokenIn.toLowerCase())
      return { symbol: s.symbolIn, decimals: s.decimalsIn, listed: true };
    if (lc === s.tokenOut.toLowerCase())
      return { symbol: s.symbolOut, decimals: s.decimalsOut, listed: true };
  }
  if (lc === ZERO) return { symbol: chain?.nativeSymbol ?? "ETH", decimals: 18, listed: true };
  return { symbol: short(address), decimals: 0, listed: true };
}

/** A recipient as the owner knows it: Address Book label, ENS name, or short address. */
function recipientName(a: PendingAction, address: string): string {
  if (a.kind === "send" && a.summary.recipient.toLowerCase() === address.toLowerCase())
    return a.summary.label ?? a.summary.ensName ?? short(address);
  return short(address);
}

function allowance(amount: unknown, decimals: number, symbol: string): string {
  const n = toBig(amount);
  if (n >= MAX_UINT160) return `an unlimited amount of ${symbol}`;
  return `${units(n, decimals)} ${symbol}`;
}

/** A contract the chain profile names, as "the Uniswap v3 position manager (0xC364…FE88)". */
function contractName(chain: ChainView | undefined, address: string): string {
  const k = chain?.contracts?.find((c) => c.address.toLowerCase() === address.toLowerCase());
  if (!k) return short(address);
  return `${k.name.startsWith("Uniswap") ? "the " : ""}${k.name} (${short(address)})`;
}

/** What the action needs that the Policy does not list, in plain words, from `policy.additions`. */
function notInPolicy(
  a: PendingAction,
  chain: ChainView | undefined,
  chains: ChainView[],
): { key: string; what: string; where: string }[] {
  const add = a.policy.additions;
  if (!add) return [];
  return [
    ...add.chains.map((c) => ({
      key: `chain ${c}`,
      what: chains.find((x) => x.id === c)?.name ?? c,
      where: "allowed chains",
    })),
    ...add.contracts.map((c) => ({
      key: `contract ${c}`,
      what: contractName(chain, c).replace(/^the /, ""),
      where: "allowed contracts",
    })),
    ...add.tokens.map((t) => ({
      key: `token ${t}`,
      what: `${tokenInfo(a, chain, t).symbol} (${short(t)})`,
      where: "allowed tokens",
    })),
    ...add.recipients.map((r) => ({
      key: `recipient ${r}`,
      what: recipientName(a, r),
      where: "address book",
    })),
  ];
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
      if (toBig(d.amount) === 0n)
        return `Remove ${contractName(chain, d.spender)}'s allowance to move your ${t.symbol}.`;
      return `Allow ${contractName(chain, d.spender)} to move ${allowance(d.amount, t.decimals, t.symbol)} from your account.`;
    }
    case "permit2Approve": {
      const t = tokenInfo(a, chain, d.token);
      if (toBig(d.amount) === 0n)
        return `In Permit2, remove ${contractName(chain, d.spender)}'s allowance to spend your ${t.symbol}.`;
      const until = new Date(d.expiration * 1000).toLocaleString();
      return `Through Permit2, let ${contractName(chain, d.spender)} spend ${allowance(d.amount, t.decimals, t.symbol)} until ${until}.`;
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
    case "nativeTransfer":
      return `Send ${units(d.amount, 18)} ${native} to ${recipientName(a, d.to)} (${d.to}).`;
    case "erc20Transfer": {
      const t = tokenInfo(a, chain, d.token);
      return `Send ${units(d.amount, t.decimals)} ${t.symbol} to ${recipientName(a, d.to)} (${d.to}).`;
    }
    case "contractCall": {
      const value = toBig(d.value);
      const fn = d.signature ?? `the function with selector ${d.selector}`;
      const args = d.args?.length ? ` with ${d.args.join(", ")}` : "";
      return `Call ${fn}${args} on ${d.to}${value > 0n ? `, sending ${units(value, 18)} ${native}` : ""}.`;
    }
    case "liquidity": {
      const id = d.tokenId === null ? "" : ` #${toBig(d.tokenId)}`;
      const who = [
        ...new Set(
          d.recipients.map((r) =>
            r.toLowerCase() === a.account.toLowerCase() ? "your account" : short(r),
          ),
        ),
      ].join(" and ");
      const value = toBig(d.value);
      const eth =
        value > 0n
          ? `, sending up to ${units(value, 18)} ${native} and taking back what is not used`
          : "";
      const where = `Uniswap ${d.version} position${id}`;
      switch (d.op) {
        case "open":
          return `Open a ${d.version} position through ${contractName(chain, d.manager)}, owned by ${who}${eth}.`;
        case "add":
          return `Add liquidity to ${where}${eth}.`;
        case "remove":
          return `Remove liquidity from ${where} and collect its fees, paid to ${who}.`;
        case "collect":
          return `Collect the fees of ${where}, paid to ${who}.`;
      }
    }
  }
}

/** The card's headline for each kind of action. */
function Title({ a, chain }: { a: PendingAction; chain: ChainView | undefined }) {
  const native = chain?.nativeSymbol ?? "ETH";
  switch (a.kind) {
    case "swap": {
      const s = a.summary;
      return (
        <>
          <span>{s.side === "exactIn" ? "Swap" : "Buy"}</span>
          <strong>
            {units(s.amountIn, s.decimalsIn)} {s.symbolIn}
          </strong>
          <ArrowRight size={14} />
          <strong>
            {units(s.amountOut, s.decimalsOut)} {s.symbolOut}
          </strong>
        </>
      );
    }
    case "wrap":
    case "unwrap": {
      const [from, to] = a.kind === "wrap" ? [native, `W${native}`] : [`W${native}`, native];
      return (
        <>
          <span>{a.kind === "wrap" ? "Wrap" : "Unwrap"}</span>
          <strong>
            {units(a.summary.amount, 18)} {from}
          </strong>
          <ArrowRight size={14} />
          <strong>{to}</strong>
        </>
      );
    }
    case "send": {
      const s = a.summary;
      return (
        <>
          <span>Send</span>
          <strong>
            {units(s.amount, s.decimals)} {s.symbol}
          </strong>
          <ArrowRight size={14} />
          <strong>{s.label ?? s.ensName ?? short(s.recipient)}</strong>
        </>
      );
    }
    case "call":
      return (
        <>
          <span>Call</span>
          <strong className="mono">
            {a.summary.signature ??
              (a.decoded[0]?.kind === "contractCall" ? a.decoded[0].selector : "")}
          </strong>
          <span className="muted">on {short(a.summary.target)}</span>
        </>
      );
    case "revoke":
      return (
        <>
          <span>Revoke</span>
          <strong>{a.summary.symbol}</strong>
          <span className="muted">
            allowance of {a.summary.spenderName ?? short(a.summary.spender)}
          </span>
        </>
      );
    case "liquidity": {
      const s = a.summary;
      const pool = `${s.base}/${s.quote} ${s.fee / 10_000}%`;
      const id = `${s.version} #${s.tokenId}`;
      switch (s.op) {
        case "open":
          return (
            <>
              <span>Open</span>
              <strong>{pool}</strong>
              <span className="muted">{s.version} position</span>
            </>
          );
        case "add":
          return (
            <>
              <span>Add to</span>
              <strong>{id}</strong>
              <span className="muted">{pool}</span>
            </>
          );
        case "remove":
          return (
            <>
              <span>Remove</span>
              <strong>{s.percent}%</strong>
              <span className="muted">
                of {id} {pool}
              </span>
            </>
          );
        case "collect":
          return (
            <>
              <span>Collect fees</span>
              <strong>{id}</strong>
              <span className="muted">{pool}</span>
            </>
          );
        case "rebalance":
          return (
            <>
              <span>Rebalance</span>
              <strong>{id}</strong>
              <span className="muted">{pool}</span>
            </>
          );
      }
    }
  }
}

/**
 * Two token amounts, base token first as in the pair's name ("0.5 WETH + 750 USDC"), leaving out
 * a zero side.
 */
function pairAmounts(
  s: { symbol0: string; symbol1: string; decimals0: number; decimals1: number; base: string },
  a0: unknown,
  a1: unknown,
): string {
  const parts = [
    toBig(a0) > 0n ? `${units(a0, s.decimals0)} ${s.symbol0}` : null,
    toBig(a1) > 0n ? `${units(a1, s.decimals1)} ${s.symbol1}` : null,
  ];
  if (s.base === s.symbol1 && s.base !== s.symbol0) parts.reverse();
  const shown = parts.filter(Boolean);
  return shown.length ? shown.join(" + ") : "nothing";
}

/** Rows that explain what this kind of action does. */
function Details({
  a,
  chain,
  compact,
}: {
  a: PendingAction;
  chain: ChainView | undefined;
  compact?: boolean;
}) {
  const native = chain?.nativeSymbol ?? "ETH";
  switch (a.kind) {
    case "swap": {
      const s = a.summary;
      return (
        <>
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
        </>
      );
    }
    case "wrap":
    case "unwrap":
      return (
        <>
          <dt>Contract</dt>
          <dd className="mono small">W{native}</dd>
        </>
      );
    case "send": {
      const s = a.summary;
      return (
        <>
          <dt>Recipient</dt>
          <dd className="mono small">{s.recipient}</dd>
          {s.ensName ? (
            <>
              <dt>ENS name</dt>
              <dd>{s.ensName}</dd>
            </>
          ) : null}
          <dt>Address book</dt>
          <dd>
            {s.label ? (
              <>
                Saved as <strong>{s.label}</strong>
              </>
            ) : (
              <Badge tone="warn">not saved</Badge>
            )}
            {s.recipientIsContract ? (
              <>
                {" "}
                <Badge tone="info">contract</Badge>
              </>
            ) : null}
          </dd>
        </>
      );
    }
    case "call": {
      const s = a.summary;
      return (
        <>
          <dt>Contract</dt>
          <dd className="mono small">
            {s.target} {s.targetIsContract ? null : <Badge tone="warn">no contract code</Badge>}
          </dd>
          <dt>Function</dt>
          <dd className="mono small">
            {s.signature ??
              `unknown (selector ${a.decoded[0]?.kind === "contractCall" ? a.decoded[0].selector : "?"})`}
            {s.signature && a.decoded[0]?.kind === "contractCall" ? (
              <div className="muted call-note">
                The agent named this function. The contract runs whatever function has selector{" "}
                {a.decoded[0].selector}.
              </div>
            ) : null}
          </dd>
          {s.args?.length ? (
            <>
              <dt>Arguments</dt>
              <dd className="mono small call-args">
                {s.args.map((x, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: arguments are positional.
                  <div key={i}>{x}</div>
                ))}
              </dd>
            </>
          ) : null}
          {toBig(s.value) > 0n ? (
            <>
              <dt>Sends</dt>
              <dd>
                {units(s.value, 18)} {native}
              </dd>
            </>
          ) : null}
        </>
      );
    }
    case "revoke": {
      const s = a.summary;
      return (
        <>
          <dt>Spender</dt>
          <dd className="mono small">
            {s.spenderName ? `${s.spenderName} · ` : ""}
            {s.spender}
          </dd>
          <dt>Allowance now</dt>
          <dd>
            {allowance(s.previous, s.decimals, s.symbol)}
            {s.via === "permit2" ? " through Permit2" : ""}
          </dd>
        </>
      );
    }
    case "liquidity": {
      const s = a.summary;
      const adds = s.op === "open" || s.op === "add";
      const r = s.rebalance;
      return (
        <>
          {r ? (
            <>
              <dt>From</dt>
              <dd>
                {num(r.fromPriceLower)} to {num(r.fromPriceUpper)} {s.quote} per {s.base}
              </dd>
              <dt>Withdraw</dt>
              <dd>
                {pairAmounts(s, r.withdraw0, r.withdraw1)} with its fees, at least{" "}
                {pairAmounts(s, r.withdraw0Min, r.withdraw1Min)}. The old position is left empty.
              </dd>
              <dt>Swap</dt>
              <dd>
                {r.swap ? (
                  <>
                    {units(r.swap.amountIn, r.swap.decimalsIn)} {r.swap.symbolIn} for{" "}
                    {units(r.swap.amountOut, r.swap.decimalsOut)} {r.swap.symbolOut}, at least{" "}
                    {units(r.swap.minimumOut, r.swap.decimalsOut)}
                    {r.swap.priceImpactPct !== null
                      ? `, moving the price ${num(r.swap.priceImpactPct)}%`
                      : ""}
                    .{" "}
                    <span className="muted" title={r.swap.route}>
                      {r.swap.route ? routeText(r.swap.route) : "Through Uniswap v3"}, quoted
                      onchain.
                    </span>
                  </>
                ) : (
                  "none: the withdrawal is already in the new range's ratio"
                )}
              </dd>
            </>
          ) : null}
          <dt>{r ? "New range" : "Range"}</dt>
          <dd>
            <RangeBar p={{ ...s, inRange: s.tickLower <= s.tick && s.tick < s.tickUpper }} />
          </dd>
          {r ? (
            <>
              <dt>Deposit</dt>
              <dd>
                {pairAmounts(s, s.amount0, s.amount1)}
                {r.swap ? " at the price the swap leaves" : " at the current price"}, from what the
                withdrawal pays now{r.swap ? " and the swap's minimum" : ""}. What is left over
                stays in the account.
              </dd>
              <dt>At most</dt>
              <dd>
                {pairAmounts(s, s.amount0Max, s.amount1Max)}.{" "}
                <span className="muted">
                  If the price moves before the last step, part may come from the account's balance,
                  or the step reverts and the funds stay in the account.
                </span>
              </dd>
              {s.version === "v3" ? (
                <>
                  <dt>At least</dt>
                  <dd>{pairAmounts(s, s.amount0Min, s.amount1Min)}, or it reverts</dd>
                </>
              ) : null}
            </>
          ) : null}
          {adds ? (
            <>
              <dt>Deposit</dt>
              <dd>{pairAmounts(s, s.amount0, s.amount1)} at the current price</dd>
              <dt>At most</dt>
              <dd>
                {pairAmounts(s, s.amount0Max, s.amount1Max)}
                {s.version === "v4" ? (
                  <>
                    .{" "}
                    <span className="muted">
                      If the price moves within your slippage limit before it lands. What the
                      deposit does not use stays in your account.
                    </span>
                  </>
                ) : null}
              </dd>
              {s.version === "v3" ? (
                <>
                  <dt>At least</dt>
                  <dd>{pairAmounts(s, s.amount0Min, s.amount1Min)}, or it reverts</dd>
                </>
              ) : null}
            </>
          ) : null}
          {s.op === "remove" ? (
            <>
              <dt>Withdraw</dt>
              <dd>{pairAmounts(s, s.amount0, s.amount1)} at the current price</dd>
              <dt>At least</dt>
              <dd>{pairAmounts(s, s.amount0Min, s.amount1Min)}, or it reverts</dd>
            </>
          ) : null}
          {s.op !== "open" && !r && (toBig(s.fees0) > 0n || toBig(s.fees1) > 0n) ? (
            <>
              <dt>Fees collected</dt>
              <dd>{pairAmounts(s, s.fees0, s.fees1)}</dd>
            </>
          ) : null}
          {s.market ? (
            <>
              <dt>Market price</dt>
              <dd>
                {num(s.market.price)} {s.quote} per {s.base}. The pool's {num(s.price)}
                {r?.swap ? " after the swap" : ""} is within its {s.fee / 10_000}% fee and your
                slippage limit of it ({num(s.market.low)} to {num(s.market.high)}).{" "}
                <span className="muted">
                  {s.market.source === "direct" ? "Quoted onchain." : "Quoted by the Trading API."}
                </span>
              </dd>
            </>
          ) : null}
          {s.poolShare !== null ? (
            <>
              <dt>Pool share</dt>
              <dd>{s.poolShare}% of the pool's liquidity at this price</dd>
            </>
          ) : null}
          <dt>Pays</dt>
          <dd>
            this account only
            {s.op === "open" || r ? `, which receives the ${r ? "new " : ""}position NFT` : ""}
          </dd>
          {!compact ? (
            <>
              <dt>Position manager</dt>
              <dd className="mono small">
                {s.manager} <span className="muted">({s.version})</span>
              </dd>
            </>
          ) : null}
          <dt>Spending caps</dt>
          <dd className="muted">
            Not counted: the liquidity stays yours.
            {s.op === "open" || s.op === "add" || r
              ? " The deposit counts toward what Autopilot may deposit in a day."
              : null}
          </dd>
          {s.version === "v3" && (s.symbol0 === `W${native}` || s.symbol1 === `W${native}`) ? (
            <>
              <dt>Note</dt>
              <dd className="muted">
                The v3 position manager is paid in W{native}, and pays W{native} back.
              </dd>
            </>
          ) : null}
        </>
      );
    }
  }
}

export function ApprovalCard({ action, compact }: { action: PendingAction; compact?: boolean }) {
  const { status, chains } = useApp();
  const now = useTick(1000);
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [askPassword, setAskPassword] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const [recipientLabel, setRecipientLabel] = useState("");
  const a = action;
  const chain = chains.find((c) => c.id === a.profileId);
  const st = STATUS[a.status] ?? { label: a.status, tone: "neutral" as const };
  const waiting = a.status === "awaiting_approval";
  const blocked = a.policy.violations.some((v) => SAFETY.has(v));
  const remaining = a.expiresAt - now;
  const router = a.decoded.find((d) => d.kind === "routerExecute");
  const routerMatches =
    router && chain ? router.router.toLowerCase() === chain.router.address.toLowerCase() : null;
  const locked = status?.wallet !== "unlocked";
  const missing = notInPolicy(a, chain, chains);
  const canAllow = waiting && !blocked && missing.length > 0;
  const needsName = (a.policy.additions?.recipients.length ?? 0) > 0;
  // What the owner can still do about a violation. Once the action is decided, nothing.
  const violationNote = (v: string) => {
    if (SAFETY.has(v)) return " This cannot be approved.";
    if (!waiting) return "";
    return canAllow && LISTED.has(v)
      ? " Approve it once, or always allow it."
      : " You can still approve it by hand.";
  };

  const approve = async (password?: string, remember = false) => {
    setBusy("approve");
    setError(null);
    try {
      await api.approve(
        a.id,
        password,
        remember ? { remember, ...(needsName ? { recipientLabel } : {}) } : {},
      );
      setAskPassword(false);
      setAllowing(false);
    } catch (e) {
      // A password form shows its own error.
      if (!password) setError(e);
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
      listed: t.listed,
      text: units(n, t.decimals),
      sign: n > 0n ? 1 : n < 0n ? -1 : 0,
    };
  });

  return (
    <section className={`approval ${waiting ? "approval-live" : ""}`} aria-label="Pending action">
      <header className="approval-head">
        <div className="approval-title">
          <Title a={a} chain={chain} />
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
        <Details a={a} chain={chain} compact={compact} />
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
                {d.listed ? null : (
                  <>
                    {" "}
                    <span className="mono muted">{short(d.token)}</span>{" "}
                    <Badge tone="warn">not in your token list</Badge>
                  </>
                )}
              </li>
            ))}
            {a.sim.nftTransfers?.map((n) => (
              <li
                key={`${n.contract}-${String(n.tokenId)}-${n.direction}`}
                className={n.direction === "in" ? "good" : "bad"}
              >
                {n.direction === "in" ? "+" : "−"}
                {n.amount !== undefined ? ` ${String(n.amount)} ×` : ""} NFT #{String(n.tokenId)} of{" "}
                {short(n.contract)}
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
                {violationNote(v)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <div className="policy-ok small">
          <CheckCircle2 size={14} className="good" /> Within your policy
        </div>
      )}

      {canAllow ? (
        <div className="not-in-policy small">
          <div>Not in your policy{chain ? ` for ${chain.name}` : ""}:</div>
          <ul>
            {missing.map((m) => (
              <li key={m.key}>
                {m.what} <span className="muted">· {m.where}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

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
          {allowing ? (
            <div className="allow-form">
              <p className="small">
                Adds {missing.length === 1 ? "it" : "them"} to your policy, then approves this
                action. That loosens your policy, so it needs your password. You can remove{" "}
                {missing.length === 1 ? "it" : "them"} in Settings.
              </p>
              {needsName ? (
                <input
                  aria-label="Name for your address book"
                  placeholder="Name for your address book"
                  maxLength={64}
                  value={recipientLabel}
                  onChange={(e) => setRecipientLabel(e.target.value)}
                />
              ) : null}
              <div className="approval-actions">
                <PasswordForm
                  label="Wallet password"
                  submit="Allow and approve"
                  autoFocus={!needsName}
                  action={(pw) => approve(pw, true)}
                />
                <Button variant="ghost" onClick={() => setAllowing(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : askPassword ? (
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
                {canAllow ? "Approve once" : "Approve"}
              </Button>
              {canAllow ? (
                <Button disabled={remaining <= 0} onClick={() => setAllowing(true)}>
                  Always allow
                </Button>
              ) : null}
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
