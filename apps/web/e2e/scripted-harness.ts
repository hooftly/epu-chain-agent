import { EventQueue } from "../../daemon/src/harness/launch.ts";
import type { HarnessAdapter } from "../../daemon/src/harness/types.ts";
import { upstream } from "../../shim/src/index.ts";

type Client = Awaited<ReturnType<ReturnType<typeof upstream>>>;
type Args = Record<string, unknown>;

/**
 * Rebalance the account's first WETH/USDC v3 position to a range mostly above its price, which
 * holds mostly WETH, so the rebalance swaps USDC for it.
 */
async function rebalanceArgs(client: Client): Promise<Args> {
  const res = await client.callTool({ name: "get_positions", arguments: {} });
  const text = (res.content as { text?: string }[])[0]?.text ?? "{}";
  const { positions } = JSON.parse(text) as {
    positions: { id: string; version: string; pair: string; price: number }[];
  };
  const p = positions.find((x) => x.version === "v3" && x.pair === "WETH/USDC");
  if (!p) throw new Error("no WETH/USDC v3 position to rebalance");
  return {
    version: "v3",
    positionId: p.id,
    range: { min: p.price * 0.995, max: p.price * 1.06 },
  };
}

/** Which tool a message asks for, in place of a model's choice. */
function plan(text: string): {
  tool: string;
  args: Args | ((client: Client) => Promise<Args>);
  reply: string;
} {
  const t = text.toLowerCase();
  if (t.includes("rebalance"))
    return {
      tool: "prepare_rebalance_position",
      args: rebalanceArgs,
      reply: "I prepared the rebalance. Approve or reject it in the app.",
    };
  if (t.includes("chart"))
    return { tool: "show_chart", args: { kind: "allocation" }, reply: "Here is your allocation." };
  if (t.includes("quote"))
    return {
      tool: "get_quote",
      args: { tokenIn: "ETH", tokenOut: "USDC", amount: "0.02" },
      reply: "Here is the quote. Nothing has been prepared.",
    };
  const send = /send ([\d.]+) (\w+) to (0x[0-9a-f]{40})/i.exec(text);
  if (send)
    return {
      tool: "prepare_send",
      args: { amount: send[1], token: send[2], to: send[3] },
      reply: "I prepared the send. Approve or reject it in the app.",
    };
  const lp = /provide ([\d.]+) (\w+) and (\w+) liquidity/i.exec(text);
  if (lp)
    return {
      tool: "prepare_open_position",
      args: {
        tokenA: lp[2],
        tokenB: lp[3],
        version: "v3",
        feePct: 0.05,
        range: { percent: 5 },
        amountA: lp[1],
      },
      reply:
        "I prepared a v3 position 5% either side of the price. Approve or reject it in the app.",
    };
  if (t.includes("swap"))
    return {
      tool: "prepare_swap",
      args: { tokenIn: "ETH", tokenOut: "USDC", amount: "0.02" },
      reply: "I prepared the swap. Approve or reject it in the app.",
    };
  return { tool: "get_portfolio", args: {}, reply: "Here is your portfolio." };
}

/**
 * A Harness without a model: each message maps to one tool, called through the daemon's MCP
 * endpoint with the session's own token, exactly as a real agent's shim would. As `omp`, it stands
 * in for OMP and serves OpenAI-compatible sources, without calling their model.
 */
export function scriptedHarness(id: "claude-code" | "omp" = "claude-code"): HarnessAdapter {
  return {
    id,
    supports: (s) =>
      id === "omp"
        ? s.kind === "openai-compatible"
        : s.kind === "subscription" && s.vendor === "anthropic",
    status: async () => ({
      installed: true,
      version: "scripted",
      meetsMinimum: true,
      signedIn: true,
    }),
    // What a subscription may pick; the scripted Harness runs no model either way.
    models: async () => ["fable", "opus", "sonnet", "haiku"],
    async start(o) {
      const events = new EventQueue();
      const connect = upstream({
        url: o.mcp.env.EPU_MCP_URL as string,
        token: o.mcp.env.EPU_SESSION_TOKEN as string,
      });
      return {
        events,
        nativeId: () => "scripted",
        async send(text) {
          const p = plan(text);
          (async () => {
            events.push({ type: "text", delta: "Checking… " });
            const client = await connect();
            const args = typeof p.args === "function" ? await p.args(client) : p.args;
            events.push({ type: "tool_use", name: `mcp__epu__${p.tool}`, input: args });
            const res = await client.callTool({ name: p.tool, arguments: args });
            if (res.isError) {
              const first = (res.content as { text?: string }[])[0];
              events.push({ type: "text", delta: `The tool failed: ${first?.text ?? ""}` });
            } else {
              events.push({ type: "text", delta: p.reply });
            }
            events.push({ type: "turn_end" });
          })().catch((e) => {
            events.push({ type: "error", message: String(e) });
            events.push({ type: "turn_end" });
          });
        },
        async interrupt() {
          events.push({ type: "turn_end" });
        },
        async close() {
          events.close();
        },
      };
    },
  };
}
