import { useState } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  LabelList,
  Line,
  LineChart,
  ReferenceArea,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ChartSpec } from "../api.ts";
import { num, usd } from "../format.ts";

/** Categorical slots for the dark surface, in fixed order (validated for CVD separation). */
export const SERIES = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23"];
const INK = { primary: "#efefef", secondary: "#9c9c9c", grid: "#2c2c2c", surface: "#191919" };

function rangeLabel(spec: ChartSpec): string {
  const r = spec.range;
  const parts: string[] = [];
  if (r.from !== undefined && r.to !== undefined)
    parts.push(`${new Date(r.from).toLocaleString()} – ${new Date(r.to).toLocaleString()}`);
  if (r.fromBlock !== undefined && r.toBlock !== undefined)
    parts.push(`blocks ${r.fromBlock}–${r.toBlock}`);
  else if (r.toBlock !== undefined) parts.push(`block ${r.toBlock}`);
  return parts.join(" · ");
}

function TooltipBox({
  active,
  payload,
  label,
  format,
}: {
  active?: boolean;
  payload?: { value: number; name: string; color?: string }[];
  label?: string | number;
  format: (v: number) => string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="chart-tip">
      <div className="chart-tip-label">{label}</div>
      {payload.map((p) => (
        <div key={p.name} className="chart-tip-row">
          <span className="swatch" style={{ background: p.color }} />
          <span>{p.name}</span>
          <strong>{format(p.value)}</strong>
        </div>
      ))}
    </div>
  );
}

/** Draw a ChartSpec the daemon computed. Every figure comes from the spec itself. */
export function ChartView({ spec }: { spec: ChartSpec }) {
  const [table, setTable] = useState(false);
  const range = rangeLabel(spec);
  const series = spec.series[0];
  const overTime = spec.kind === "price_history" || spec.kind === "position_range";
  const isUsd = !overTime;
  // A position's range, shaded between its min and max marks.
  const band =
    spec.kind === "position_range"
      ? {
          lo: spec.marks?.find((m) => m.label === "min")?.y,
          hi: spec.marks?.find((m) => m.label === "max")?.y,
        }
      : null;
  const fmt = (v: number) => (isUsd ? usd(v) : num(v));

  let body: React.ReactNode;
  if (!series || series.points.length === 0) {
    body = <div className="empty">No data to chart.</div>;
  } else if (overTime) {
    const data = series.points.map((p) => ({ x: Number(p.x), y: p.y }));
    // Keep the range and the marks in view even when the price never reached them.
    const ys = [...data.map((d) => d.y), ...(spec.marks ?? []).map((m) => m.y)];
    const [yMin, yMax] = [Math.min(...ys), Math.max(...ys)];
    const margin = (yMax - yMin) * 0.08 || Math.abs(yMax) * 0.02 || 1;
    const time = (v: number) =>
      new Date(v).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit" });
    body = (
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={data} margin={{ top: 12, right: 16, bottom: 4, left: 4 }}>
          <CartesianGrid stroke={INK.grid} vertical={false} />
          <XAxis
            dataKey="x"
            type="number"
            scale="time"
            domain={["dataMin", "dataMax"]}
            tickFormatter={time}
            stroke={INK.secondary}
            tick={{ fontSize: 11 }}
            minTickGap={40}
          />
          <YAxis
            domain={band ? [yMin - margin, yMax + margin] : ["auto", "auto"]}
            tickFormatter={(v: number) => num(v, 4)}
            stroke={INK.secondary}
            tick={{ fontSize: 11 }}
            width={64}
          />
          <Tooltip
            cursor={{ stroke: INK.secondary, strokeDasharray: "3 3" }}
            content={({ active, payload, label }) => (
              <TooltipBox
                active={active}
                payload={payload?.map((p) => ({
                  value: Number(p.value),
                  name: series.name,
                  color: SERIES[0],
                }))}
                label={label === undefined ? undefined : time(Number(label))}
                format={fmt}
              />
            )}
          />
          {band?.lo !== undefined && band.hi !== undefined ? (
            <ReferenceArea
              y1={band.lo}
              y2={band.hi}
              fill={SERIES[2]}
              fillOpacity={0.14}
              stroke="none"
              ifOverflow="extendDomain"
            />
          ) : null}
          {(spec.marks ?? []).map((m) => (
            <ReferenceLine
              key={m.label}
              y={m.y}
              stroke={INK.secondary}
              strokeDasharray="4 4"
              label={{
                value: `${m.label} ${num(m.y)}`,
                fill: INK.secondary,
                fontSize: 11,
                position: "insideTopRight",
              }}
            />
          ))}
          <Line
            type="monotone"
            dataKey="y"
            name={series.name}
            stroke={SERIES[0]}
            strokeWidth={2}
            dot={false}
            activeDot={{ r: 4, stroke: INK.surface, strokeWidth: 2 }}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    );
  } else {
    // Allocation and quote breakdown: one magnitude per category, as horizontal bars.
    const data = series.points.map((p) => ({ x: String(p.x), y: p.y }));
    const height = Math.max(120, data.length * 34 + 24);
    body = (
      <ResponsiveContainer width="100%" height={height}>
        <BarChart
          data={data}
          layout="vertical"
          margin={{ top: 4, right: 72, bottom: 4, left: 4 }}
          barCategoryGap={6}
        >
          <XAxis type="number" hide domain={[0, "dataMax"]} />
          <YAxis
            type="category"
            dataKey="x"
            width={spec.kind === "quote_breakdown" ? 200 : 72}
            stroke={INK.secondary}
            tick={{ fontSize: 12, fill: INK.primary }}
            tickLine={false}
            axisLine={false}
          />
          <Tooltip
            cursor={{ fill: "rgba(255,255,255,0.04)" }}
            content={({ active, payload, label }) => (
              <TooltipBox
                active={active}
                payload={payload?.map((p) => ({
                  value: Number(p.value),
                  name: series.name,
                  color: SERIES[0],
                }))}
                label={label}
                format={fmt}
              />
            )}
          />
          <Bar
            dataKey="y"
            name={series.name}
            maxBarSize={28}
            radius={[0, 4, 4, 0]}
            isAnimationActive={false}
          >
            {data.map((d) => (
              <Cell key={d.x} fill={SERIES[0]} />
            ))}
            <LabelList
              dataKey="y"
              position="right"
              formatter={(v: unknown) => fmt(Number(v))}
              fill={INK.primary}
              fontSize={12}
            />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    );
  }

  return (
    <figure className="chart">
      <figcaption className="chart-head">
        <span className="chart-title">{spec.title}</span>
        <button type="button" className="link-btn" onClick={() => setTable((t) => !t)}>
          {table ? "Chart" : "Table"}
        </button>
      </figcaption>
      {table && series ? (
        <table className="data-table">
          <thead>
            <tr>
              <th>{overTime ? "Time" : "Item"}</th>
              <th className="num">{series.name}</th>
            </tr>
          </thead>
          <tbody>
            {series.points.map((p) => (
              <tr key={String(p.x)}>
                <td>{overTime ? new Date(Number(p.x)).toLocaleString() : p.x}</td>
                <td className="num">{fmt(p.y)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        body
      )}
      <div className="chart-source">
        Source: {spec.source}
        {range && !spec.source.includes(range) ? ` · ${range}` : ""}
      </div>
    </figure>
  );
}
