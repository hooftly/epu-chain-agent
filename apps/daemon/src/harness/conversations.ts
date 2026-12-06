import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  AppError,
  type ChatMessage,
  type ConnectionUnavailableReason,
  type Conversation,
  type HarnessId,
  harnessFor,
  type InferenceSource,
  type LocalModels,
  type ModelConnection,
  type OpenAICompatibleEndpoint,
  type ToolRecord,
} from "@epu-chain/shared";
import type { App } from "../app.ts";
import { ANTHROPIC_API, type Upstream } from "../relay/relay.ts";
import { actionNote } from "./action-note.ts";
import { freshDir, privateDir } from "./launch.ts";
import type { SignIn } from "./sign-in.ts";
import type { HarnessAdapter, HarnessEvent, HarnessRun } from "./types.ts";

const id = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url")}`;
const TITLE_MAX = 60;
export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-5-5";

/** First line of the first message, shortened: titles never come from a model (Req 7.5). */
export function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > TITLE_MAX
    ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…`
    : line || "New conversation";
}

/** Strip a Harness's MCP prefix so tool names match the Daemon's records. */
export const plainToolName = (name: string) => name.replace(/^mcp__epu__?/, "");

interface Running {
  run: HarnessRun;
  sessionId: string;
  sessionDir: string;
  busy: boolean;
  /** Assistant text since the last tool call or turn start, and when it began. */
  pending: { text: string; at: number };
  /** Settles when the Harness's events end and its session is cleaned up. */
  done?: Promise<void>;
}

export interface ConversationsOptions {
  adapters: HarnessAdapter[];
  /** Base URL the Harness uses to reach the Daemon, e.g. http://127.0.0.1:4870. */
  daemonUrl: string;
  /** How the Harness starts the MCP shim. */
  shim: () => Promise<{ command: string; args: string[] }>;
  instructions: () => Promise<string>;
  /** Endpoint checks for connection status; replaced in tests. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  /** Where Anthropic API traffic goes; a stub in tests. */
  anthropicBase?: string;
  /** The model servers looked for on this computer; `LOCAL_SERVERS` unless a test replaces it. */
  localServers?: readonly LocalServerCandidate[];
}

/** A model server the Daemon looks for on 127.0.0.1, at the port it uses by default. */
export interface LocalServerCandidate {
  name: string;
  port: number;
}

/** Common OpenAI-compatible model servers and their default ports (Req 6.9). */
export const LOCAL_SERVERS: readonly LocalServerCandidate[] = [
  { name: "Ollama", port: 11434 },
  { name: "LM Studio", port: 1234 },
  { name: "llama.cpp", port: 8080 },
  { name: "vLLM", port: 8000 },
  { name: "Jan", port: 1337 },
  { name: "KoboldCpp", port: 5001 },
];

/** How long a local server may take to list its models before it counts as absent. */
const LOCAL_PROBE_MS = 1_500;

/** One spelling for a base URL, so a saved endpoint matches the server it points at. */
const sameEndpoint = (a: string, b: string) => {
  const norm = (u: string) =>
    u.trim().toLowerCase().replace(/\/+$/, "").replace("://localhost", "://127.0.0.1");
  return norm(a) === norm(b);
};

/**
 * Conversations and the Harness runs behind them. One Harness process serves a conversation while
 * it is open; its session, tokens and session folder end with it.
 */
export class Conversations {
  readonly #app: App;
  readonly #o: ConversationsOptions;
  readonly #running = new Map<string, Running>();
  readonly #starting = new Map<string, Promise<Running>>();

  constructor(app: App, o: ConversationsOptions) {
    this.#app = app;
    this.#o = o;
  }

  adapter(harness: HarnessId): HarnessAdapter {
    const a = this.#o.adapters.find((x) => x.id === harness);
    if (!a) throw new AppError("BadRequest", `${harness} is not available in this build`);
    return a;
  }

  create(source: InferenceSource): Conversation {
    const harness = harnessFor(source);
    this.adapter(harness);
    const now = Date.now();
    const c: Conversation = {
      id: id("c"),
      title: "New conversation",
      harness,
      source,
      nativeId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.#app.store.createConversation(c);
    this.#app.emit({ type: "conversation", conversation: c });
    return c;
  }

  get(conversationId: string): Conversation {
    const c = this.#app.store.getConversation(conversationId);
    if (!c) throw new AppError("BadRequest", "no such conversation");
    return c;
  }

  transcript(conversationId: string): {
    conversation: Conversation;
    messages: ChatMessage[];
    tools: ToolRecord[];
    busy: boolean;
  } {
    return {
      conversation: this.get(conversationId),
      messages: this.#app.store.listMessages(conversationId),
      tools: this.#app.store.listToolRecords(conversationId),
      busy: this.#running.get(conversationId)?.busy ?? false,
    };
  }

  isRunning(conversationId: string): boolean {
    return this.#running.has(conversationId);
  }

  async send(conversationId: string, text: string): Promise<void> {
    if (this.#app.wallet.state === "sealed") {
      throw new AppError("Sealed", "sign in to the app before starting a conversation");
    }
    const c = this.get(conversationId);
    const r = await this.#ensure(c);
    if (r.busy)
      throw new AppError("BadRequest", "the agent is still answering; wait or interrupt it");
    const now = Date.now();
    const earlier = this.#app.store.listMessages(c.id);
    if (earlier.length === 0) {
      this.#app.store.updateConversation(c.id, { title: titleFrom(text) });
    }
    // Proposals the owner decided since writing last: the agent hears of them only here.
    const last = earlier.findLast((m) => m.role === "user");
    const note = last ? actionNote(this.#app.store.actionUpdates(c.id, last.createdAt, now)) : null;
    // The owner's words are stored and shown as written; only the Harness gets the note.
    this.#saveMessage(c.id, "user", text, now);
    r.busy = true;
    r.pending = { text: "", at: Date.now() };
    await r.run.send(note ? `${note}\n\n${text}` : text);
  }

  async interrupt(conversationId: string): Promise<void> {
    await this.#running.get(conversationId)?.run.interrupt();
  }

  async stop(conversationId: string): Promise<void> {
    const r = this.#running.get(conversationId);
    if (!r) return;
    await r.run.close();
    // Wait for the session's tokens to be revoked and its folder removed.
    await r.done;
  }

  async stopAll(): Promise<void> {
    for (const a of this.#o.adapters) a.signIn?.cancel();
    await Promise.all([...this.#running.keys()].map((k) => this.stop(k)));
  }

  /** A Harness's own sign-in, for the owner to start from the app (Req 7.8). */
  signIn(harness: HarnessId): SignIn {
    const s = this.adapter(harness).signIn;
    if (!s) throw new AppError("BadRequest", `${harness} cannot be signed in from the app`);
    return s;
  }

  #saveMessage(conversationId: string, role: "user" | "assistant", text: string, at: number) {
    const m: ChatMessage = { id: id("m"), conversationId, role, text, createdAt: at };
    try {
      this.#app.store.addMessage(m);
    } catch {
      // A message containing a vault value is not kept.
      return;
    }
    this.#app.store.updateConversation(conversationId, {});
    this.#app.emit({ type: "message", message: m });
    this.#app.emit({ type: "conversation", conversation: this.get(conversationId) });
  }

  #flush(conversationId: string, r: Running) {
    if (r.pending.text.trim())
      this.#saveMessage(conversationId, "assistant", r.pending.text, r.pending.at);
    r.pending = { text: "", at: Date.now() };
  }

  #ensure(c: Conversation): Promise<Running> {
    const running = this.#running.get(c.id);
    if (running) return Promise.resolve(running);
    let starting = this.#starting.get(c.id);
    if (!starting) {
      starting = this.#start(c).finally(() => this.#starting.delete(c.id));
      this.#starting.set(c.id, starting);
    }
    return starting;
  }

  /** The relay route for a source, or none for a subscription (Req 7.3). */
  #upstream(source: InferenceSource): Upstream | null {
    if (source.kind === "anthropic-api") {
      if (!this.#app.wallet.vault().has("anthropic.apiKey")) {
        throw new AppError("BadRequest", "set the anthropic.apiKey secret first");
      }
      return {
        kind: "anthropic",
        base: this.#o.anthropicBase ?? ANTHROPIC_API,
        keyName: "anthropic.apiKey",
      };
    }
    if (source.kind === "openai-compatible") {
      const keyName = `openai.${source.sourceId}.apiKey` as const;
      if (source.hasKey && !this.#app.wallet.vault().has(keyName)) {
        throw new AppError("BadRequest", `set the ${keyName} secret first`);
      }
      return {
        kind: "openai-compatible",
        base: source.baseUrl,
        ...(source.hasKey ? { keyName } : {}),
      };
    }
    return null;
  }

  async #start(c: Conversation): Promise<Running> {
    const adapter = this.adapter(c.harness);
    const { sessionId, sessionToken } = this.#app.openSession(c.id);
    const sessionDir = join(this.#app.config.runtimeDir, "sessions", sessionId);
    try {
      const upstream = this.#upstream(c.source);
      const relay = upstream
        ? {
            baseUrl:
              upstream.kind === "anthropic"
                ? `${this.#o.daemonUrl}/relay/anthropic`
                : `${this.#o.daemonUrl}/relay/openai/v1`,
            token: this.#app.openRelay(sessionId, upstream),
          }
        : undefined;
      await freshDir(sessionDir);
      const stateDir = await privateDir(join(this.#app.config.dataDir, "harness", c.id));
      const shim = await this.#o.shim();
      const run = await adapter.start({
        sessionDir,
        stateDir,
        source: c.source,
        instructions: await this.#o.instructions(),
        mcp: {
          command: shim.command,
          args: shim.args,
          env: { EPU_MCP_URL: `${this.#o.daemonUrl}/mcp`, EPU_SESSION_TOKEN: sessionToken },
        },
        ...(relay ? { relay } : {}),
        ...(c.nativeId ? { resumeId: c.nativeId } : {}),
        secrets: this.#app.wallet.secretValues(),
      });
      const r: Running = {
        run,
        sessionId,
        sessionDir,
        busy: false,
        pending: { text: "", at: Date.now() },
      };
      this.#running.set(c.id, r);
      r.done = this.#pump(c.id, r);
      return r;
    } catch (e) {
      this.#app.closeSession(sessionId);
      await rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      throw e;
    }
  }

  async #pump(conversationId: string, r: Running): Promise<void> {
    const emit = (event: HarnessEvent) => this.#app.emit({ type: "chat", conversationId, event });
    try {
      for await (const event of r.run.events) {
        if (event.type === "text") {
          // A piece of text is placed at its first delta, so it sorts after earlier tool calls.
          if (!r.pending.text) r.pending.at = Date.now();
          r.pending.text += event.delta;
          emit(event);
        } else if (event.type === "tool_use") {
          this.#flush(conversationId, r);
          emit({ ...event, name: plainToolName(event.name) });
        } else if (event.type === "error") {
          emit({ type: "error", message: this.#app.errorText(new Error(event.message)) });
        } else {
          this.#flush(conversationId, r);
          r.busy = false;
          const nativeId = r.run.nativeId();
          if (nativeId && nativeId !== this.get(conversationId).nativeId) {
            this.#app.store.updateConversation(conversationId, { nativeId });
          }
          emit(event);
        }
      }
    } finally {
      this.#flush(conversationId, r);
      if (r.busy) emit({ type: "turn_end" });
      this.#running.delete(conversationId);
      this.#app.closeSession(r.sessionId);
      await rm(r.sessionDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // connections ------------------------------------------------------------

  endpoints(): OpenAICompatibleEndpoint[] {
    return this.#app.store.getSetting<OpenAICompatibleEndpoint[]>("openaiEndpoints") ?? [];
  }

  saveEndpoint(e: OpenAICompatibleEndpoint): void {
    const rest = this.endpoints().filter((x) => x.sourceId !== e.sourceId);
    this.#app.store.setSetting("openaiEndpoints", [...rest, e]);
  }

  removeEndpoint(sourceId: string): void {
    this.#app.store.setSetting(
      "openaiEndpoints",
      this.endpoints().filter((x) => x.sourceId !== sourceId),
    );
  }

  /**
   * Model servers running on this computer (Req 6.9). Each usual port on 127.0.0.1 is asked for
   * its model list; nothing else is contacted, and nothing is saved until the owner adds one.
   */
  async localModels(): Promise<LocalModels> {
    const looked = [...(this.#o.localServers ?? LOCAL_SERVERS)];
    const saved = this.endpoints();
    const ompStatus = this.#o.adapters.some((a) => a.id === "omp")
      ? this.adapter("omp").status({
          kind: "openai-compatible",
          sourceId: "local",
          baseUrl: "http://127.0.0.1/v1",
          model: "-",
          hasKey: false,
        })
      : null;
    const answers = await Promise.all(
      looked.map(async ({ name, port }) => {
        const baseUrl = `http://127.0.0.1:${port}/v1`;
        const models = await this.#models(baseUrl, undefined, LOCAL_PROBE_MS);
        if (!Array.isArray(models) || models.length === 0) return null;
        const added = saved.find((e) => sameEndpoint(e.baseUrl, baseUrl));
        return { name, baseUrl, models, sourceId: added?.sourceId ?? null };
      }),
    );
    const s = await ompStatus;
    const omp: LocalModels["omp"] = s
      ? {
          installed: s.installed,
          meetsMinimum: s.meetsMinimum,
          ...(s.version ? { version: s.version } : {}),
        }
      : null;
    return { omp, servers: answers.filter((x) => x !== null), looked };
  }

  /** Every way to run a conversation, with whether it works now and why not (Req 6.8). */
  /** What a subscription conversation may pick besides the CLI's default; never fails the list. */
  async #subscriptionModels(h: HarnessId): Promise<string[]> {
    try {
      return (await this.adapter(h).models?.()) ?? [];
    } catch {
      return [];
    }
  }

  async connections(): Promise<ModelConnection[]> {
    const out: ModelConnection[] = [];
    const has = (h: HarnessId) => this.#o.adapters.some((a) => a.id === h);
    const vault = this.#app.wallet.state === "sealed" ? null : this.#app.wallet.vault();
    const harnessReason = async (h: HarnessId, source: InferenceSource) => {
      const status = await this.adapter(h).status(source);
      let reason: ConnectionUnavailableReason | undefined;
      if (!status.installed) reason = "notInstalled";
      else if (!status.meetsMinimum) reason = "belowMinimumVersion";
      else if (status.lockdown === "failed") reason = "lockdownFailed";
      else if (status.signedIn === false) reason = "notSignedIn";
      return { status, reason };
    };
    if (has("claude-code")) {
      const sub: InferenceSource = { kind: "subscription", vendor: "anthropic" };
      const { status, reason } = await harnessReason("claude-code", sub);
      out.push({
        id: "claude-subscription",
        label: "Claude subscription · Claude Code",
        harness: "claude-code",
        source: sub,
        status,
        available: !reason,
        ...(reason ? { reason } : { models: await this.#subscriptionModels("claude-code") }),
      });
      const api: InferenceSource = { kind: "anthropic-api", model: DEFAULT_ANTHROPIC_MODEL };
      const key = vault?.get("anthropic.apiKey");
      let apiReason = (await harnessReason("claude-code", api)).reason;
      if (!apiReason && !key) apiReason = "keyMissing";
      if (!apiReason && key)
        apiReason = await this.#check(`${this.#o.anthropicBase ?? ANTHROPIC_API}/models`, {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        });
      out.push({
        id: "anthropic-api",
        label: "Anthropic API key · Claude Code",
        harness: "claude-code",
        source: api,
        status,
        available: !apiReason,
        ...(apiReason ? { reason: apiReason } : {}),
      });
    }
    if (has("codex")) {
      const sub: InferenceSource = { kind: "subscription", vendor: "openai" };
      const { status, reason } = await harnessReason("codex", sub);
      out.push({
        id: "chatgpt-subscription",
        label: "ChatGPT subscription · Codex",
        harness: "codex",
        source: sub,
        status,
        available: !reason,
        ...(reason ? { reason } : { models: await this.#subscriptionModels("codex") }),
        ...(reason === "notSignedIn" && this.adapter("codex").signIn ? { canSignIn: true } : {}),
      });
    }
    if (has("omp")) {
      for (const e of this.endpoints()) {
        const keyName = `openai.${e.sourceId}.apiKey` as const;
        const key = vault?.get(keyName);
        const placeholder: InferenceSource = {
          kind: "openai-compatible",
          sourceId: e.sourceId,
          baseUrl: e.baseUrl,
          model: "-",
          hasKey: !!key,
        };
        const { status, reason: hr } = await harnessReason("omp", placeholder);
        const models = hr ? [] : await this.#models(e.baseUrl, key);
        const reason =
          hr ?? (models === "keyRejected" || models === "endpointUnreachable" ? models : undefined);
        const list = Array.isArray(models) ? models : [];
        const model = list[0] ?? "-";
        out.push({
          id: `openai:${e.sourceId}`,
          label: `${e.label} · OMP`,
          harness: "omp",
          source: { ...placeholder, model },
          status,
          available: !reason && list.length > 0,
          ...(reason
            ? { reason }
            : list.length === 0
              ? { reason: "endpointUnreachable" as const }
              : {}),
          models: list,
        });
      }
    }
    return out;
  }

  async #check(
    url: string,
    headers: Record<string, string>,
  ): Promise<ConnectionUnavailableReason | undefined> {
    const send = this.#o.fetch ?? ((u: string, i: RequestInit) => fetch(u, i));
    try {
      const res = await send(url, {
        headers,
        signal: AbortSignal.timeout(5_000),
        redirect: "manual",
      });
      if (res.status === 401 || res.status === 403) return "keyRejected";
      return res.ok ? undefined : "endpointUnreachable";
    } catch {
      return "endpointUnreachable";
    }
  }

  async #models(
    baseUrl: string,
    key: string | undefined,
    timeoutMs = 5_000,
  ): Promise<string[] | "keyRejected" | "endpointUnreachable"> {
    const send = this.#o.fetch ?? ((u: string, i: RequestInit) => fetch(u, i));
    try {
      const res = await send(`${baseUrl.replace(/\/+$/, "")}/models`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "manual",
      });
      if (res.status === 401 || res.status === 403) return "keyRejected";
      if (!res.ok) return "endpointUnreachable";
      const body = (await res.json()) as { data?: { id?: unknown }[] };
      return (body.data ?? []).map((m) => m.id).filter((x): x is string => typeof x === "string");
    } catch {
      return "endpointUnreachable";
    }
  }
}
