import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";

export interface ShimOptions {
  /** The Daemon's MCP endpoint, e.g. http://127.0.0.1:4870/mcp. */
  url: string;
  /** The Session Token for this Harness session. */
  token: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

/** Read the shim's settings from its environment. */
export function shimOptionsFromEnv(env: Record<string, string | undefined>): ShimOptions {
  const url = env.EPU_MCP_URL;
  const token = env.EPU_SESSION_TOKEN;
  if (!url || !token) throw new Error("EPU_MCP_URL and EPU_SESSION_TOKEN must be set");
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("EPU_MCP_URL must point at the local app");
  }
  return { url, token };
}

/**
 * A connection to the Daemon's `/mcp`, opened on first use and reopened after a failure. It
 * holds only the URL and the session's token.
 */
export function upstream(o: ShimOptions): () => Promise<Client> {
  let pending: Promise<Client> | null = null;
  return () => {
    if (!pending) {
      const client = new Client({ name: "epu-chain-shim", version: "0.1.0" });
      const transport = new StreamableHTTPClientTransport(new URL(o.url), {
        requestInit: { headers: { authorization: `Bearer ${o.token}` } },
        ...(o.fetch ? { fetch: o.fetch } : {}),
      });
      pending = client.connect(transport).then(() => client);
      pending.catch(() => {
        pending = null;
      });
    }
    return pending;
  };
}

/**
 * A stdio-side MCP server with no tools of its own: `tools/list` and `tools/call` are passed to
 * the Daemon unchanged. It holds no logic and no Secrets.
 */
export function shimServer(connect: () => Promise<Client>): Server {
  const server = new Server(
    { name: "epu-chain-agent", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler("tools/list", async (req) => (await connect()).listTools(req.params));
  server.setRequestHandler("tools/call", async (req) => (await connect()).callTool(req.params));
  return server;
}
