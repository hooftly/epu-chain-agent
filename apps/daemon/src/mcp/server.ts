import { AppError } from "@epu-chain/shared";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { App } from "../app.ts";
import type { Route } from "../http.ts";
import { callTool, TOOL_TIERS, type Tool } from "./registry.ts";
import { TOOLS } from "./tools.ts";

export const MCP_INSTRUCTIONS = `Tools for the owner's onchain wallet. Read tools look at balances, prices, pools, quotes and activity. prepare_swap proposes a swap; the app simulates it and checks the owner's policy, and only the owner, or Autopilot within the owner's limits, can approve it. No tool signs, approves, reveals keys or changes limits, except pause_autopilot, which only makes things stricter. Numbers come from the tools; do not invent prices or balances.`;

/** One MCP server instance for a session's request, with every tool bound to that session. */
export function mcpServer(app: App, sessionId: string, tools: readonly Tool[] = TOOLS): McpServer {
  const session = app.session(sessionId);
  if (!session) throw new AppError("Unauthorized", "the session has ended");
  const server = new McpServer(
    { name: "epu-chain-agent", version: "0.1.0" },
    { instructions: MCP_INSTRUCTIONS },
  );
  const ctx = { app, sessionId, conversationId: session.conversationId };
  for (const tool of tools) {
    if (!TOOL_TIERS.includes(tool.tier)) continue;
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.input,
        annotations: {
          readOnlyHint: tool.tier === "read",
          destructiveHint: false,
          openWorldHint: true,
        },
      },
      async (args: unknown) => {
        const out = await callTool(ctx, tools, tool.name, args);
        return { content: [{ type: "text" as const, text: out.text }], isError: !out.ok };
      },
    );
  }
  return server;
}

/** `/mcp` over Streamable HTTP for Session Token holders. */
export function mcpRoutes(app: App, tools: readonly Tool[] = TOOLS): Route[] {
  const handler = createMcpHandler(({ authInfo }) => {
    if (!authInfo?.clientId) throw new AppError("Unauthorized", "a session is required");
    return mcpServer(app, authInfo.clientId, tools);
  });
  const serve: Route["handler"] = ({ req, sessionId }) => {
    if (!sessionId || !app.session(sessionId)) {
      throw new AppError("Unauthorized", "the session has ended");
    }
    return handler.fetch(req, { authInfo: { token: "session", clientId: sessionId, scopes: [] } });
  };
  return (["POST", "GET", "DELETE"] as const).map((method) => ({
    method,
    path: "/mcp",
    auth: "session" as const,
    handler: serve,
  }));
}
