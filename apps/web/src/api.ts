import type {
  ActivityEntry,
  ChartSpec,
  ChatMessage,
  Conversation,
  InferenceSource,
  ModelConnection,
  OpenAICompatibleEndpoint,
  PendingAction,
  Policy,
  StatusResponse,
  ToolRecord,
} from "@epu-chain/shared";

export type {
  ActivityEntry,
  ChartSpec,
  ChatMessage,
  Conversation,
  InferenceSource,
  ModelConnection,
  PendingAction,
  Policy,
  StatusResponse,
  ToolRecord,
};

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface Portfolio {
  chain: string;
  chainName: string;
  fork: boolean;
  account: string;
  blockNumber: string;
  totalUsd: number;
  holdings: {
    symbol: string;
    address: string;
    amount: string;
    priceUsd: number | null;
    valueUsd: number | null;
  }[];
  priceSource: string;
  /** Every asset counted, held or not: the native asset first, then the profile's tokens. */
  tracked: string[];
  walletUsd?: number;
  positionsUsd?: number | null;
  positionCount?: number | null;
}

export interface PositionView {
  version: "v3" | "v4";
  id: string;
  pair: string;
  pool: string;
  feePct: number;
  hooks: string | null;
  token0: { address: string; symbol: string };
  token1: { address: string; symbol: string };
  base: string;
  quote: string;
  priceLower: number;
  priceUpper: number;
  price: number;
  inRange: boolean;
  amount0: string;
  amount1: string;
  fees0: string;
  fees1: string;
  valueUsd: number | null;
  feesUsd: number | null;
}

export interface Positions {
  chain: string;
  blockNumber: string;
  positions: PositionView[];
  totalUsd: number;
  closed: { v3: number; v4: number };
  notOwned: string[];
  savedV4: string[];
  priceSource: string;
  note: string;
}

export interface ChainView {
  id: string;
  name: string;
  chainId: number;
  fork: boolean;
  explorer: string;
  nativeSymbol: string;
  router: { version: string; address: string };
  /** The profile's Uniswap contracts, which the Policy may allow. */
  contracts?: { name: string; address: string }[];
  active: boolean;
  rpcSet: boolean;
}

export interface SecretView {
  name: string;
  set: boolean;
  hint: string | null;
}

export interface KeystoreView {
  name: string;
  address: string;
  forkOnly: boolean;
  active: boolean;
}

export type ChatEvent =
  | { type: "text"; delta: string }
  | { type: "tool_use"; name: string; input: unknown }
  | { type: "turn_end" }
  | { type: "error"; message: string };

export type ServerEvent =
  | { type: "status" }
  | { type: "action"; action: PendingAction }
  | { type: "activity"; id: number }
  | { type: "tool"; record: ToolRecord }
  | { type: "conversation"; conversation: Conversation }
  | { type: "message"; message: ChatMessage }
  | { type: "chat"; conversationId: string; event: ChatEvent };

/** A client for the daemon. The owner token lives only in memory. */
export class Api {
  token: string | null = null;
  onUnauthorized: () => void = () => undefined;

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(path, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } } | null)?.error;
      if (res.status === 401 && this.token) this.onUnauthorized();
      throw new ApiError(err?.code ?? "Error", err?.message ?? res.statusText, res.status);
    }
    return data as T;
  }

  status = () => this.request<StatusResponse>("GET", "/api/status");
  setup = (body: {
    mode: "create" | "import";
    name: string;
    password: string;
    privateKey?: string;
    forkOnly?: boolean;
  }) => this.request<{ address: string }>("POST", "/api/setup/keystore", body);
  async login(password: string): Promise<void> {
    const { ownerToken } = await this.request<{ ownerToken: string }>("POST", "/api/owner/login", {
      password,
    });
    this.token = ownerToken;
  }
  unlock = (password: string, minutes?: number) =>
    this.request<StatusResponse>("POST", "/api/owner/unlock", {
      password,
      ...(minutes ? { minutes } : {}),
    });
  lock = () => this.request<StatusResponse>("POST", "/api/lock");
  pause = () => this.request<StatusResponse>("POST", "/api/pause");
  resume = (password: string) =>
    this.request<StatusResponse>("POST", "/api/owner/resume", { password });
  policy = () => this.request<Policy>("GET", "/api/owner/policy");
  setPolicy = (policy: Policy, password?: string) =>
    this.request<Policy>("PUT", "/api/owner/policy", { policy, ...(password ? { password } : {}) });
  secrets = () => this.request<SecretView[]>("GET", "/api/owner/secrets");
  setSecret = (name: string, value: string) =>
    this.request<SecretView>("PUT", `/api/owner/secrets/${encodeURIComponent(name)}`, { value });
  deleteSecret = (name: string) =>
    this.request<unknown>("DELETE", `/api/owner/secrets/${encodeURIComponent(name)}`);
  keystores = () =>
    this.request<{ keystores: KeystoreView[]; foundry: { name: string; address: string }[] }>(
      "GET",
      "/api/owner/keystores",
    );
  addKeystore = (body: {
    mode: "create" | "import" | "adopt";
    name: string;
    password: string;
    privateKey?: string;
    forkOnly?: boolean;
  }) => this.request<KeystoreView>("POST", "/api/owner/keystores", body);
  chains = () => this.request<ChainView[]>("GET", "/api/owner/chains");
  activateChain = (id: string) =>
    this.request<StatusResponse>("PUT", "/api/owner/chains/active", { id });
  portfolio = () => this.request<Portfolio>("GET", "/api/owner/portfolio");
  positions = () => this.request<Positions>("GET", "/api/owner/positions");
  saveV4Positions = (ids: string[]) =>
    this.request<{ ids: string[] }>("PUT", "/api/owner/positions/v4", { ids });
  activity = (types: string[] = [], limit = 200) => {
    const q = new URLSearchParams(types.map((t) => ["type", t]));
    q.set("limit", String(limit));
    return this.request<ActivityEntry[]>("GET", `/api/owner/activity?${q}`);
  };
  actions = (status: string[] = []) => {
    const q = new URLSearchParams(status.map((s) => ["status", s]));
    return this.request<PendingAction[]>("GET", `/api/owner/actions?${q}`);
  };
  action = (id: string) => this.request<PendingAction>("GET", `/api/owner/actions/${id}`);
  approve = (id: string, password?: string) =>
    this.request<PendingAction>(
      "POST",
      `/api/owner/actions/${id}/approve`,
      password ? { password } : {},
    );
  reject = (id: string) => this.request<PendingAction>("POST", `/api/actions/${id}/reject`);
  connections = () => this.request<ModelConnection[]>("GET", "/api/owner/connections");
  endpoints = () => this.request<OpenAICompatibleEndpoint[]>("GET", "/api/owner/endpoints");
  saveEndpoint = (e: OpenAICompatibleEndpoint) =>
    this.request<OpenAICompatibleEndpoint[]>("PUT", `/api/owner/endpoints/${e.sourceId}`, {
      label: e.label,
      baseUrl: e.baseUrl,
    });
  removeEndpoint = (id: string) =>
    this.request<OpenAICompatibleEndpoint[]>("DELETE", `/api/owner/endpoints/${id}`);
  conversations = () => this.request<Conversation[]>("GET", "/api/owner/conversations");
  createConversation = (source: InferenceSource) =>
    this.request<Conversation>("POST", "/api/owner/conversations", { source });
  transcript = (id: string) =>
    this.request<{
      conversation: Conversation;
      messages: ChatMessage[];
      tools: ToolRecord[];
      busy: boolean;
    }>("GET", `/api/owner/conversations/${id}`);
  send = (id: string, text: string) =>
    this.request<unknown>("POST", `/api/owner/conversations/${id}/messages`, { text });
  interrupt = (id: string) =>
    this.request<unknown>("POST", `/api/owner/conversations/${id}/interrupt`);

  /**
   * Follow the daemon's event stream until `signal` aborts. EventSource cannot send the owner
   * token, so the stream is read from fetch and parsed here.
   */
  async events(onEvent: (e: ServerEvent) => void, signal: AbortSignal): Promise<void> {
    const res = await fetch("/api/owner/events", {
      headers: { authorization: `Bearer ${this.token}` },
      signal,
    });
    if (!res.ok || !res.body) throw new ApiError("Stream", "event stream refused", res.status);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      let i = buffer.indexOf("\n\n");
      while (i >= 0) {
        const block = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        const data = block
          .split("\n")
          .filter((l) => l.startsWith("data: "))
          .map((l) => l.slice(6))
          .join("\n");
        if (data) {
          try {
            onEvent(JSON.parse(data) as ServerEvent);
          } catch {
            // ignore a malformed event
          }
        }
        i = buffer.indexOf("\n\n");
      }
    }
  }
}

export const api = new Api();
