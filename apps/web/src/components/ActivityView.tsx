import { useCallback, useEffect, useState } from "react";
import { type ActivityEntry, api } from "../api.ts";
import { short, usd } from "../format.ts";
import { useApp, useEvents } from "../state.tsx";
import { Badge, Empty, ErrorText } from "./ui.tsx";

const GROUPS: { label: string; types: string[] }[] = [
  {
    label: "Actions",
    types: [
      "action.prepared",
      "action.approved",
      "action.rejected",
      "action.expired",
      "action.refused",
    ],
  },
  { label: "Transactions", types: ["action.submitted", "action.confirmed", "action.failed"] },
  { label: "Wallet", types: ["wallet.unlock", "wallet.lock"] },
  { label: "Autopilot", types: ["autopilot.pause", "autopilot.resume"] },
  { label: "Settings", types: ["policy.change", "chain.activate"] },
];

const TONE: Record<string, "good" | "bad" | "warn" | "info" | "neutral"> = {
  "action.confirmed": "good",
  "action.failed": "bad",
  "action.refused": "bad",
  "action.approved": "info",
  "action.submitted": "info",
  "action.prepared": "neutral",
  "autopilot.pause": "warn",
  "wallet.unlock": "warn",
};

function detailText(e: ActivityEntry): string {
  const d = e.detail as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof d.title === "string") parts.push(d.title);
  else if (typeof d.symbolIn === "string" && typeof d.symbolOut === "string")
    parts.push(`${typeof d.kind === "string" ? d.kind : "swap"} ${d.symbolIn} → ${d.symbolOut}`);
  if (typeof d.step === "number" && typeof d.of === "number")
    parts.push(`step ${d.step} of ${d.of}`);
  if (typeof d.depositUsd === "number") parts.push(`deposit ${usd(d.depositUsd)}`);
  if (Array.isArray(d.violations) && d.violations.length)
    parts.push(`violations: ${d.violations.join(", ")}`);
  if (Array.isArray(d.fields)) parts.push(`changed: ${d.fields.join(", ")}`);
  if (typeof d.minutes === "number") parts.push(`${d.minutes} min`);
  if (typeof d.profileId === "string") parts.push(d.profileId);
  if (typeof d.reason === "string") parts.push(d.reason);
  if (typeof d.error === "string") parts.push(d.error);
  return parts.join(" · ");
}

export function ActivityView() {
  const { chains } = useApp();
  const [active, setActive] = useState<string[]>([]);
  const [entries, setEntries] = useState<ActivityEntry[]>([]);
  const [error, setError] = useState<unknown>(null);

  const types = GROUPS.filter((g) => active.includes(g.label)).flatMap((g) => g.types);
  const key = types.join(",");
  // biome-ignore lint/correctness/useExhaustiveDependencies: types are captured through key.
  const load = useCallback(() => {
    api.activity(types).then(setEntries).catch(setError);
  }, [key]);
  useEffect(load, [load]);
  useEvents((e) => e.type === "activity", load);

  const explorer = chains.find((c) => c.active && !c.fork)?.explorer;

  return (
    <div className="page page-wide">
      <h2>Activity</h2>
      <div className="chips">
        {GROUPS.map((g) => (
          <button
            key={g.label}
            type="button"
            className="chip"
            aria-pressed={active.includes(g.label)}
            onClick={() =>
              setActive((a) =>
                a.includes(g.label) ? a.filter((x) => x !== g.label) : [...a, g.label],
              )
            }
          >
            {g.label}
          </button>
        ))}
      </div>
      <ErrorText error={error} />
      {entries.length === 0 ? <Empty>No activity yet.</Empty> : null}
      <table className="data-table activity">
        <tbody>
          {entries.map((e) => (
            <tr key={e.id ?? `${e.at}-${e.type}`}>
              <td className="muted small nowrap">{new Date(e.at).toLocaleString()}</td>
              <td className="nowrap">
                <Badge tone={TONE[e.type] ?? "neutral"}>{e.type}</Badge>
              </td>
              <td className="muted small nowrap">{e.source}</td>
              <td className="small activity-detail">
                {detailText(e)}
                {e.usdOut !== null ? ` · ${usd(e.usdOut)}` : ""}
              </td>
              <td className="small mono nowrap">
                {e.txHash ? (
                  explorer ? (
                    <a href={`${explorer}/tx/${e.txHash}`} target="_blank" rel="noreferrer">
                      {short(e.txHash)}
                    </a>
                  ) : (
                    short(e.txHash)
                  )
                ) : e.actionId ? (
                  <span className="muted">{e.actionId}</span>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
