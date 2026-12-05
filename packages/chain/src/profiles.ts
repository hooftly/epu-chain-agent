import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Address, AppError, ChainProfile, type UniswapDeployment } from "@epu-chain/shared";
import { type Chain, createPublicClient, defineChain, http, type PublicClient } from "viem";

/** Chain profiles shipped with the repository. */
export const REPO_CHAINS_DIR = join(import.meta.dir, "..", "..", "..", "chains");

/** Chain profiles the user adds: `$XDG_CONFIG_HOME/epu-chain-agent/chains`. */
export function userChainsDir(env: Record<string, string | undefined> = process.env): string {
  const base = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  return join(base, "epu-chain-agent", "chains");
}

/**
 * Load every `*.json` profile from the given directories, in order. A profile in a later
 * directory replaces one with the same id from an earlier directory; a duplicate id within
 * one directory is an error. Missing directories are skipped.
 */
export async function loadProfiles(dirs: string[]): Promise<Map<string, ChainProfile>> {
  const profiles = new Map<string, ChainProfile>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const seen = new Set<string>();
    const files = (await readdir(dir)).filter((f) => f.endsWith(".json")).sort();
    for (const file of files) {
      let raw: unknown;
      try {
        raw = JSON.parse(await readFile(join(dir, file), "utf8"));
      } catch {
        throw new AppError("InvalidProfile", `${file}: not valid JSON`);
      }
      const parsed = ChainProfile.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues.map(
          (i) => `${i.path.join(".") || "(root)"}: ${i.message}`,
        );
        throw new AppError("InvalidProfile", `${file}: ${issues.join("; ")}`);
      }
      if (seen.has(parsed.data.id)) {
        throw new AppError("InvalidProfile", `${file}: duplicate profile id "${parsed.data.id}"`);
      }
      seen.add(parsed.data.id);
      profiles.set(parsed.data.id, parsed.data);
    }
  }
  return profiles;
}

/** Return a Uniswap deployment address the profile must have, or fail with UnavailableOnChain. */
export function requireAddress(profile: ChainProfile, key: keyof UniswapDeployment): Address {
  const value = profile.uniswap[key];
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "address" in value) return value.address;
  throw new AppError(
    "UnavailableOnChain",
    `${key} is not configured for ${profile.name} (${profile.id})`,
    { profileId: profile.id, feature: key },
  );
}

export interface ActiveChain {
  profile: ChainProfile;
  chain: Chain;
  client: PublicClient;
}

function toViemChain(profile: ChainProfile, rpcUrl: string): Chain {
  return defineChain({
    id: profile.chainId,
    name: profile.name,
    nativeCurrency: { name: profile.nativeSymbol, symbol: profile.nativeSymbol, decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "Explorer", url: profile.explorer } },
    contracts: { multicall3: { address: profile.multicall3 } },
  });
}

/**
 * Connect a profile to its RPC endpoint and confirm the endpoint serves the profile's chain.
 * Errors never include the RPC URL, which is a Secret.
 */
export async function activateProfile(
  profile: ChainProfile,
  rpcUrl: string,
  opts: { timeoutMs?: number } = {},
): Promise<ActiveChain> {
  const chain = toViemChain(profile, rpcUrl);
  const client = createPublicClient({
    chain,
    // A local fork mines instantly; poll receipts and blocks faster there.
    pollingInterval: profile.fork ? 500 : 4_000,
    // Every read asks for the current block. A cached block number would let a balance read
    // right after a confirmation miss it.
    cacheTime: 0,
    // Never follow an offchain lookup (EIP-3668): a contract would choose the URL the Daemon
    // fetches. ENS names behind offchain resolvers do not resolve.
    ccipRead: false,
    // Concurrent requests share one JSON-RPC batch (price history reads 48 past blocks at once).
    transport: http(rpcUrl, {
      // A local fork loads state from its upstream the first time it is read, so a call that
      // touches much new state (a large swap quote crossing many ticks) can take tens of seconds.
      timeout: opts.timeoutMs ?? (profile.fork ? 60_000 : 10_000),
      retryCount: 1,
      batch: { batchSize: 100 },
    }),
  });
  let reported: number;
  try {
    reported = await client.getChainId();
  } catch {
    throw new AppError(
      "UpstreamError",
      `RPC endpoint for ${profile.id} did not answer eth_chainId`,
      {
        profileId: profile.id,
      },
    );
  }
  if (reported !== profile.chainId) {
    throw new AppError(
      "ChainIdMismatch",
      `RPC endpoint for ${profile.id} reports chain ${reported}, but the profile expects ${profile.chainId}`,
      { profileId: profile.id, expected: profile.chainId, reported },
    );
  }
  return { profile, chain, client };
}
