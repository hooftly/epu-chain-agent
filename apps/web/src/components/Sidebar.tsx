import {
  Activity,
  ChartPie,
  CircleCheck,
  CircleSlash,
  MessageSquare,
  Plus,
  Settings,
  Wallet,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type Conversation, type InferenceSource, type ModelConnection } from "../api.ts";
import { ago } from "../format.ts";
import { portfolioFrom, useApp, useEvents } from "../state.tsx";
import { LocalModelSetup } from "./LocalModels.tsx";
import { SignInButton } from "./SignIn.tsx";
import { Badge, Button, Empty, ErrorText, Modal } from "./ui.tsx";

export const REASONS: Record<string, string> = {
  notInstalled: "The CLI is not installed",
  belowMinimumVersion: "The CLI is older than the tested version",
  notSignedIn: "Not signed in; run the CLI's login once",
  endpointUnreachable: "The endpoint could not be reached",
  keyRejected: "The API key was rejected",
  keyMissing: "Add an API key in Settings → Connections",
  lockdownFailed: "This Codex version can't be restricted to the app's tools, so it is off",
};

/** Why a connection is unavailable. One the app can sign in shows a button instead of a step. */
export function reasonText(c: { reason?: string; canSignIn?: boolean }): string {
  if (c.canSignIn) return "Not signed in";
  return REASONS[c.reason ?? ""] ?? c.reason ?? "";
}

/** The CLI behind a connection, by name, for its sign-in button. */
export const HARNESS_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  omp: "OMP",
};

/** The reason a connection is unavailable, and its sign-in button when the app can start one. */
export function Unavailable({ c, onSignedIn }: { c: ModelConnection; onSignedIn: () => void }) {
  return (
    <>
      <div className="muted small">{reasonText(c)}</div>
      {c.canSignIn ? (
        <SignInButton
          harness={c.harness}
          name={HARNESS_NAMES[c.harness] ?? c.harness}
          onDone={onSignedIn}
        />
      ) : null}
    </>
  );
}

function NewConversation({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { setView } = useApp();
  const [connections, setConnections] = useState<ModelConnection[] | null>(null);
  const [models, setModels] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [addLocal, setAddLocal] = useState(false);

  const load = useCallback(() => {
    setConnections(null);
    setError(null);
    api
      .connections()
      .then(setConnections)
      .catch((e) => setError(e));
  }, []);
  useEffect(() => {
    if (!open) return;
    setAddLocal(false);
    load();
  }, [open, load]);
  const hasLocal = connections?.some((c) => c.source.kind === "openai-compatible") ?? false;

  const start = async (c: ModelConnection) => {
    let source: InferenceSource = c.source;
    const model = models[c.id];
    // A subscription with no pick runs the CLI's own default model.
    if (model) source = { ...source, model };
    setBusy(c.id);
    setError(null);
    try {
      const conv = await api.createConversation(source);
      setView({ kind: "chat", id: conv.id });
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="New conversation">
      <p className="muted small">
        Pick how the agent runs. Subscriptions use your own signed-in CLI; API keys and endpoints go
        through the app's relay so the agent never holds the key.
      </p>
      {connections === null && !error ? <div className="muted">Checking connections…</div> : null}
      <ul className="connections">
        {connections?.map((c) => (
          <li key={c.id} className={c.available ? "" : "unavailable"}>
            <div className="conn-main">
              {c.available ? (
                <CircleCheck size={16} className="good" />
              ) : (
                <CircleSlash size={16} className="muted" />
              )}
              <div>
                <div className="conn-label">{c.label}</div>
                {c.available ? (
                  <div className="muted small">
                    {c.status?.version ? `${c.harness} ${c.status.version}` : c.harness}
                  </div>
                ) : (
                  <Unavailable c={c} onSignedIn={load} />
                )}
              </div>
            </div>
            {c.available && c.source.kind === "anthropic-api" ? (
              <input
                className="model-input"
                aria-label="Model"
                value={models[c.id] ?? c.source.model}
                onChange={(e) => setModels((m) => ({ ...m, [c.id]: e.target.value }))}
              />
            ) : null}
            {c.available && c.source.kind === "subscription" && (c.models?.length ?? 0) > 0 ? (
              <select
                className="model-input"
                aria-label="Model"
                value={models[c.id] ?? ""}
                onChange={(e) => setModels((m) => ({ ...m, [c.id]: e.target.value }))}
              >
                <option value="">CLI default</option>
                {c.models?.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            ) : null}
            {c.available && c.source.kind === "openai-compatible" && (c.models?.length ?? 0) > 0 ? (
              <select
                className="model-input"
                aria-label="Model"
                value={models[c.id] ?? c.source.model}
                onChange={(e) => setModels((m) => ({ ...m, [c.id]: e.target.value }))}
              >
                {c.models?.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            ) : null}
            <Button
              variant="primary"
              disabled={!c.available}
              busy={busy === c.id}
              onClick={() => start(c)}
            >
              Start
            </Button>
          </li>
        ))}
      </ul>
      {connections !== null && (!hasLocal || addLocal) ? (
        <section className="add-local">
          <h4>Add a local model</h4>
          <p className="muted small">
            Run a model on this computer with Ollama, LM Studio, llama.cpp or any server that speaks
            the OpenAI API. The app looks for it at the usual ports.
          </p>
          <LocalModelSetup onAdded={load} />
        </section>
      ) : null}
      {connections !== null && hasLocal && !addLocal ? (
        <button type="button" className="link-btn add-local-link" onClick={() => setAddLocal(true)}>
          Add a local model
        </button>
      ) : null}
      <ErrorText error={error} />
    </Modal>
  );
}

export function Sidebar() {
  const { view, setView, status } = useApp();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [picker, setPicker] = useState(false);

  const load = useCallback(() => {
    api
      .conversations()
      .then(setConversations)
      .catch(() => undefined);
  }, []);
  useEffect(load, [load]);
  useEvents((e) => e.type === "conversation", load);

  const activeId = view.kind === "chat" ? view.id : null;
  return (
    <nav className="sidebar" aria-label="Conversations">
      <div className="brand">
        <Wallet size={18} />
        <span>EPU Chain Agent</span>
      </div>
      <Button variant="primary" className="new-conv" onClick={() => setPicker(true)}>
        <Plus size={15} /> New conversation
      </Button>
      <div className="conv-list">
        {conversations.length === 0 ? <Empty>No conversations yet.</Empty> : null}
        {conversations.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`conv ${c.id === activeId ? "active" : ""}`}
            onClick={() => setView({ kind: "chat", id: c.id })}
          >
            <MessageSquare size={14} />
            <span className="conv-title">{c.title || "New conversation"}</span>
            <span className="muted small">{ago(c.updatedAt)}</span>
          </button>
        ))}
      </div>
      <div className="side-nav">
        <button
          type="button"
          className={view.kind === "portfolio" ? "active" : ""}
          onClick={() => setView(portfolioFrom(view))}
        >
          <ChartPie size={15} /> Portfolio
        </button>
        <button
          type="button"
          className={view.kind === "activity" ? "active" : ""}
          onClick={() => setView({ kind: "activity" })}
        >
          <Activity size={15} /> Activity
        </button>
        <button
          type="button"
          className={view.kind === "settings" ? "active" : ""}
          onClick={() => setView({ kind: "settings" })}
        >
          <Settings size={15} /> Settings
          {status?.activeProfile?.fork ? <Badge tone="fork">fork</Badge> : null}
        </button>
      </div>
      <NewConversation open={picker} onClose={() => setPicker(false)} />
    </nav>
  );
}
