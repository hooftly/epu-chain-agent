import { type ActiveChain, activateProfile, loadProfiles } from "@epu-chain/chain";
import {
  type ActivitySource,
  type ActivityType,
  AppError,
  type ChainProfile,
  type Policy,
  type StatusResponse,
} from "@epu-chain/shared";
import { TokenStore } from "./auth/tokens.ts";
import { type Config, paths } from "./config.ts";
import { Wallet } from "./owner/wallet.ts";
import { Store } from "./store/db.ts";

/** Everything the routes, tools and runners share. */
export class App {
  readonly config: Config;
  readonly store: Store;
  readonly tokens: TokenStore;
  readonly wallet: Wallet;
  readonly profiles: Map<string, ChainProfile>;
  #active: ActiveChain | null = null;

  private constructor(config: Config, store: Store, profiles: Map<string, ChainProfile>) {
    this.config = config;
    this.store = store;
    this.profiles = profiles;
    this.tokens = new TokenStore();
    this.wallet = new Wallet({
      store,
      vaultPath: paths(config).vault,
      keystoreDir: config.keystoreDir,
      profiles: () => [...profiles.values()],
      scryptN: config.scryptN,
      onAutoLock: () => this.log("wallet.lock", "daemon", { reason: "auto-lock" }),
    });
    store.setSecretSource(() => this.wallet.secretValues());
  }

  static async create(config: Config): Promise<App> {
    const profiles = await loadProfiles(config.chainDirs);
    return new App(config, Store.open(paths(config).db), profiles);
  }

  log(
    type: ActivityType,
    source: ActivitySource,
    detail: Record<string, unknown> = {},
    extra: { actionId?: string; txHash?: string; usdOut?: number } = {},
  ): void {
    this.store.addActivity({ type, source, detail, ...extra });
  }

  policy(): Policy {
    const p = this.store.getPolicy();
    if (!p) throw new AppError("BadRequest", "no policy yet: finish setup first");
    return p;
  }

  profile(id: string): ChainProfile {
    const p = this.profiles.get(id);
    if (!p) throw new AppError("UnknownProfile", `no chain profile "${id}"`);
    return p;
  }

  /** The active chain, connected. Needs the vault open for the RPC URL. */
  async activeChain(): Promise<ActiveChain> {
    if (this.#active) return this.#active;
    const id = this.store.getSetting<string>("activeProfile") ?? this.#defaultProfileId();
    return this.activate(id, null);
  }

  /** Connect a profile through its RPC secret and make it the active chain. */
  async activate(id: string, source: ActivitySource | null): Promise<ActiveChain> {
    const profile = this.profile(id);
    const rpc = this.wallet.vault().get(profile.rpcSecret as never);
    if (!rpc)
      throw new AppError(
        "BadRequest",
        `set the ${profile.rpcSecret} secret before using ${profile.name}`,
      );
    const active = await activateProfile(profile, rpc);
    this.#active = active;
    this.store.setSetting("activeProfile", id);
    if (source)
      this.log("chain.activate", source, {
        profileId: id,
        chainId: profile.chainId,
        fork: profile.fork,
      });
    return active;
  }

  /** Forget the connection, e.g. after its RPC secret changes. */
  resetChain(): void {
    this.#active = null;
  }

  #defaultProfileId(): string {
    const first =
      [...this.profiles.values()].find((p) => !p.fork) ?? [...this.profiles.values()][0];
    if (!first) throw new AppError("UnknownProfile", "no chain profiles are configured");
    return first.id;
  }

  status(): StatusResponse {
    const policy = this.store.getPolicy();
    const activeId = this.store.getSetting<string>("activeProfile");
    const profile = activeId ? this.profiles.get(activeId) : undefined;
    return {
      wallet: this.wallet.state,
      approvalMode: policy?.approvalMode ?? null,
      paused: policy?.paused ?? false,
      activeProfile: profile
        ? { id: profile.id, chainId: profile.chainId, fork: profile.fork }
        : null,
      account: this.wallet.account(),
      pendingApprovals: this.store.listActions(["awaiting_approval"]).length,
    };
  }
}

/** Where a request came from, for the Activity Log. Clients say so in a header; the default is the UI. */
export function sourceOf(req: Request): ActivitySource {
  return req.headers.get("x-epu-source") === "cli" ? "cli" : "ui";
}
