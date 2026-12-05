import { isAbsolute, join } from "node:path";
import { REPO_CHAINS_DIR } from "@epu-chain/chain";
import { INSTRUCTIONS_PATH } from "./harness/shim.ts";

/** The files that ship with the Daemon. */
export interface Assets {
  /** The built web UI. */
  webDir: string;
  /** The shipped Chain Profiles. */
  chainsDir: string;
  /** The agent instructions given to every Harness. */
  instructions: string;
  /** A prebuilt MCP shim, or null to bundle the shim from source at start. */
  shim: string | null;
}

/** Where the files sit in a checkout of the repository. */
export const SOURCE_ASSETS: Assets = {
  webDir: join(import.meta.dir, "../../web/dist"),
  chainsDir: REPO_CHAINS_DIR,
  instructions: INSTRUCTIONS_PATH,
  shim: null,
};

/**
 * The Daemon's files. `EPU_CHAIN_ASSETS_DIR` names a folder built by `scripts/desktop-bundle.ts`
 * (the Desktop App sets it); otherwise the Daemon runs from the source tree.
 */
export function assetPaths(env: Record<string, string | undefined> = process.env): Assets {
  const dir = env.EPU_CHAIN_ASSETS_DIR;
  if (!dir) return SOURCE_ASSETS;
  if (!isAbsolute(dir)) throw new Error("EPU_CHAIN_ASSETS_DIR must be an absolute path");
  return {
    webDir: join(dir, "web"),
    chainsDir: join(dir, "chains"),
    instructions: join(dir, "instructions.md"),
    shim: join(dir, "shim.js"),
  };
}
