import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { shimOptionsFromEnv, shimServer, upstream } from "./index.ts";

const connect = upstream(shimOptionsFromEnv(process.env));
serveStdio(() => shimServer(connect));
