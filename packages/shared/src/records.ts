import { z } from "zod";
import { TimestampMs, TxHash, UintIsh } from "./primitives.ts";

/** The Daemon's record of one Tool call; the UI renders cards and charts from it. */
export const ToolRecord = z.object({
  id: z.string(),
  sessionId: z.string(),
  conversationId: z.string(),
  tool: z.string(),
  input: z.unknown(),
  status: z.enum(["ok", "error"]),
  data: z.unknown(),
  error: z.string().optional(),
  startedAt: TimestampMs,
  finishedAt: TimestampMs,
});
export type ToolRecord = z.output<typeof ToolRecord>;

export const ChartKind = z.enum([
  "allocation",
  "price_history",
  "quote_breakdown",
  "position_range",
]);
export type ChartKind = z.output<typeof ChartKind>;

/** Chart data computed by the Daemon. Models choose a chart; they never supply its points. */
export const ChartSpec = z.object({
  kind: ChartKind,
  title: z.string(),
  source: z.string().min(1),
  range: z.object({
    fromBlock: UintIsh.optional(),
    toBlock: UintIsh.optional(),
    from: TimestampMs.optional(),
    to: TimestampMs.optional(),
  }),
  series: z.array(
    z.object({
      name: z.string(),
      points: z.array(z.object({ x: z.union([z.number(), z.string()]), y: z.number() })),
    }),
  ),
  marks: z.array(z.object({ label: z.string(), y: z.number() })).optional(),
});
export type ChartSpec = z.output<typeof ChartSpec>;

export const ActivityType = z.enum([
  "action.prepared",
  "action.approved",
  "action.rejected",
  "action.expired",
  "action.refused",
  "action.submitted",
  "action.confirmed",
  "action.failed",
  "wallet.unlock",
  "wallet.lock",
  "autopilot.pause",
  "autopilot.resume",
  "policy.change",
  "chain.activate",
]);
export type ActivityType = z.output<typeof ActivityType>;

export const ActivitySource = z.enum(["ui", "cli", "agent", "autopilot", "daemon"]);
export type ActivitySource = z.output<typeof ActivitySource>;

export const ActivityEntry = z.object({
  id: z.number().int().optional(),
  at: TimestampMs,
  type: ActivityType,
  source: ActivitySource,
  actionId: z.string().nullable().default(null),
  txHash: TxHash.nullable().default(null),
  usdOut: z.number().nullable().default(null),
  detail: z.record(z.string(), z.unknown()),
});
export type ActivityEntry = z.output<typeof ActivityEntry>;
