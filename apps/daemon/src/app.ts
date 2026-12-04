import { randomBytes } from "node:crypto";
import { type ActiveChain, activateProfile, loadProfiles } from "@epu-chain/chain";
import {
  type ActivitySource,
  type ActivityType,
  AppError,
  type ChainProfile,
  type ChatMessage,
  type Conversation,
  type PendingAction,
  type Policy,
  type StatusResponse,
  type ToolRecord,
} from "@epu-chain/shared";
import { TradingApi } from "@epu-chain/uniswap";
import { TokenStore } from "./auth/tokens.ts";
import { type Config, paths } from "./config.ts";
import type { HarnessEvent } from "./harness/types.ts";
import { redact } from "./http.ts";
import { Wallet } from "./owner/wallet.ts";
import type { Upstream } from "./relay/relay.ts";
import { Store } from "./store/db.ts";

/** A running Harness session and the conversation it serves. */
export interface Session {
  conversationId: string;
  startedAt: number;
}

/** Events the UI stream and runners listen to. */
export type AppEvent =
  | { type: "action"; action: PendingAction }
  | { type: "tool"; record: ToolRecord }
  | { type: "conversation"; conversation: Conversation }
  | { type: "message"; message: ChatMessage }
  | { type: "chat"; conversationId: string; event: HarnessEvent }
  | { type: "activity"; id: number }
  | { type: "status" };

/** Everything the routes, tools and runners share. */
export class App {
  readonly config: Config;
  readonly store: Store;
  readonly tokens: TokenStore;
  readonly wallet: Wallet;
  readonly profiles: Map<string, ChainProfile>;
  #active: ActiveChain | null = null;
  #trading: { key: string; api: TradingApi } | null = null;
  readonly #readChains = new Map<string, Promise<ActiveChain>>();
  readonly #sessions = new Map<string, Session>();
  readonly #relays = new Map<string, Upstream>();
  readonly #listeners = new Set<(e: AppEvent) => void>();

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
    this.wallet.onChange(() => this.emit({ type: "status" }));
  }

  subscribe(listener: (e: AppEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(e: AppEvent): void {
    for (const l of this.#listeners) {
      try {
        l(e);
      } catch {
        // A failing listener must not break the caller.
      }
    }
  }

  /** Text with every vault value replaced. */
  redactText(text: string): string {
    return redact(text, this.wallet.secretValues());
  }

  /** An error's message, safe for the Activity Log: first line, vault values removed, truncated. */
  errorText(e: unknown): string {
    const message = e instanceof Error ? e.message : String(e);
    return redact((message.split("\n")[0] ?? "").trim(), this.wallet.secretValues()).slice(0, 300);
  }

  /**
   * Start a Harness session for a conversation: a session id and the Session Token its MCP shim
   * presents. Ending the session revokes every token issued for it.
   */
  openSession(conversationId: string): { sessionId: string; sessionToken: string } {
    const sessionId = `s_${randomBytes(9).toString("base64url")}`;
    this.#sessions.set(sessionId, { conversationId, startedAt: Date.now() });
    return { sessionId, sessionToken: this.tokens.issue("session", sessionId) };
  }

  closeSession(sessionId: string): void {
    this.#sessions.delete(sessionId);
    this.#relays.delete(sessionId);
    this.tokens.revokeSession(sessionId);
  }

  /**
   * Give a session a Relay Token for one upstream. Only API-key and keyless OpenAI-compatible
   * sources use the relay; a subscription session never gets one.
   */
  openRelay(sessionId: string, upstream: Upstream): string {
    if (!this.#sessions.has(sessionId)) throw new AppError("BadRequest", "no such session");
    this.#relays.set(sessionId, upstream);
    return this.tokens.issue("relay", sessionId);
  }

  relayUpstream(sessionId: string): Upstream | null {
    return this.#sessions.has(sessionId) ? (this.#relays.get(sessionId) ?? null) : null;
  }

  session(sessionId: string): Session | null {
    return this.#sessions.get(sessionId) ?? null;
  }

  /** Store a Pending Action, linked to its session's conversation, and announce it. */
  saveAction(action: PendingAction): PendingAction {
    const conversationId = action.sessionId
      ? (this.#sessions.get(action.sessionId)?.conversationId ?? null)
      : null;
    this.store.putAction(action, conversationId);
    this.emit({ type: "action", action });
    return action;
  }

  /** The Trading API client, built from the vault's key and reused while the key is unchanged. */
  /** The Trading API client when the owner has set a key; without one, swaps use the direct route. */
  tradingApi(): TradingApi | null {
    const key = this.wallet.vault().get("uniswap.tradingApiKey");
    if (!key) return null;
    if (this.#trading?.key !== key) this.#trading = { key, api: new TradingApi({ apiKey: key }) };
    return this.#trading.api;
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
    const id = this.store.addActivity({ type, source, detail, ...extra });
    this.emit({ type: "activity", id });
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

  /**
   * A chain to read from: the active one, or another profile connected for reads only. Reading
   * another chain does not change which one is active.
   */
  async readChain(id?: string): Promise<ActiveChain> {
    const active = await this.activeChain();
    if (id === undefined || id === active.profile.id) return active;
    const profile = this.profile(id);
    let pending = this.#readChains.get(id);
    if (!pending) {
      const rpc = this.wallet.vault().get(profile.rpcSecret as never);
      if (!rpc)
        throw new AppError(
          "BadRequest",
          `set the ${profile.rpcSecret} secret before using ${profile.name}`,
        );
      pending = activateProfile(profile, rpc);
      this.#readChains.set(id, pending);
      pending.catch(() => this.#readChains.delete(id));
    }
    return pending;
  }

  /** Forget the connections, e.g. after an RPC secret changes. */
  resetChain(): void {
    this.#active = null;
    this.#readChains.clear();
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
