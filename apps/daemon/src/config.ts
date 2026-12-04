import { homedir } from "node:os";
import { join } from "node:path";
import { foundryKeystoreDir, userChainsDir } from "@epu-chain/chain";
import { assetPaths } from "./assets.ts";

export interface Config {
  host: "127.0.0.1";
  port: number;
  /** Browser origins allowed to call the API (the bundled UI, plus a dev server if set). */
  uiOrigins: string[];
  dataDir: string;
  runtimeDir: string;
  keystoreDir: string;
  chainDirs: string[];
  /** scrypt cost for new keystores and the vault; lowered only in tests. */
  scryptN?: number;
}

export const DEFAULT_PORT = 4870;

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const home = env.HOME || homedir();
  const port = Number(env.EPU_CHAIN_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535)
    throw new Error("EPU_CHAIN_PORT must be a port number");
  const dataDir =
    env.EPU_CHAIN_DATA_DIR ??
    join(env.XDG_DATA_HOME || join(home, ".local", "share"), "epu-chain-agent");
  const runtimeDir =
    env.EPU_CHAIN_RUNTIME_DIR ??
    join(env.XDG_RUNTIME_DIR || join(dataDir, "run"), "epu-chain-agent");
  const uiOrigins = [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
  if (env.EPU_CHAIN_DEV_ORIGIN) uiOrigins.push(env.EPU_CHAIN_DEV_ORIGIN);
  return {
    host: "127.0.0.1",
    port,
    uiOrigins,
    dataDir,
    runtimeDir,
    keystoreDir: env.EPU_CHAIN_KEYSTORE_DIR ?? foundryKeystoreDir(env),
    chainDirs: [assetPaths(env).chainsDir, userChainsDir(env)],
  };
}

export const paths = (c: Config) => ({
  db: join(c.dataDir, "app.db"),
  vault: join(c.dataDir, "vault.json"),
});
