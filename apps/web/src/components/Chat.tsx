import { ArrowUp, Bot, Square, User } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { api, type ChatMessage, type Conversation, type ToolRecord } from "../api.ts";
import { useEvents } from "../state.tsx";
import { ToolCard } from "./ToolCard.tsx";
import { Badge, Button, ErrorText } from "./ui.tsx";

type Item =
  | { kind: "message"; at: number; message: ChatMessage }
  | { kind: "tool"; at: number; record: ToolRecord };

function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        disallowedElements={["img"]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer noopener">
              {children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

const SUGGESTIONS = [
  "What's in my wallet?",
  "Chart my allocation",
  "Show the WETH price over the last day",
  "Quote 0.1 WETH to USDC",
];

export function Chat({ id }: { id: string }) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [tools, setTools] = useState<ToolRecord[]>([]);
  const [live, setLive] = useState("");
  const [running, setRunning] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let cancelled = false;
    setConversation(null);
    setMessages([]);
    setTools([]);
    setLive("");
    setRunning([]);
    setError(null);
    stick.current = true;
    api
      .transcript(id)
      .then((t) => {
        if (cancelled) return;
        setConversation(t.conversation);
        setMessages(t.messages);
        setTools(t.tools);
        setBusy(t.busy);
      })
      .catch((e) => !cancelled && setError(e));
    return () => {
      cancelled = true;
    };
  }, [id]);

  useEvents(
    (e) =>
      (e.type === "chat" && e.conversationId === id) ||
      (e.type === "message" && e.message.conversationId === id) ||
      (e.type === "tool" && e.record.conversationId === id) ||
      (e.type === "conversation" && e.conversation.id === id),
    (e) => {
      if (e.type === "message") {
        setMessages((m) => (m.some((x) => x.id === e.message.id) ? m : [...m, e.message]));
        if (e.message.role === "assistant") setLive("");
      } else if (e.type === "tool") {
        setTools((t) => (t.some((x) => x.id === e.record.id) ? t : [...t, e.record]));
        setRunning((r) => {
          const i = r.indexOf(e.record.tool);
          return i < 0 ? r : [...r.slice(0, i), ...r.slice(i + 1)];
        });
      } else if (e.type === "conversation") {
        setConversation(e.conversation);
      } else if (e.type === "chat") {
        const ev = e.event;
        if (ev.type === "text") {
          setBusy(true);
          setLive((l) => l + ev.delta);
        } else if (ev.type === "tool_use") {
          setBusy(true);
          setRunning((r) => [...r, ev.name]);
        } else if (ev.type === "turn_end") {
          setBusy(false);
          setRunning([]);
          setLive("");
        } else if (ev.type === "error") {
          setError(new Error(ev.message));
        }
      }
    },
  );

  const items = useMemo<Item[]>(() => {
    const all: Item[] = [
      ...messages.map((m) => ({ kind: "message" as const, at: m.createdAt, message: m })),
      ...tools.map((r) => ({ kind: "tool" as const, at: r.startedAt, record: r })),
    ];
    return all.sort((a, b) => a.at - b.at);
  }, [messages, tools]);

  // Keep the view pinned to the bottom unless the owner scrolled up.
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on content changes.
  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [items, live, running]);

  const send = async (text: string) => {
    if (!text.trim() || busy) return;
    setSending(true);
    setError(null);
    try {
      await api.send(id, text.trim());
      setDraft("");
      setBusy(true);
      stick.current = true;
    } catch (e) {
      setError(e);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="chat">
      <header className="chat-head">
        <div className="chat-title">{conversation?.title ?? "…"}</div>
        {conversation ? (
          <Badge>
            {"model" in conversation.source && conversation.source.model
              ? `${conversation.harness} · ${conversation.source.model}`
              : conversation.harness}
          </Badge>
        ) : null}
      </header>
      <div
        className="chat-scroll"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="chat-inner">
          {items.length === 0 && !live && !busy ? (
            <div className="chat-empty">
              <p className="muted">Ask about your portfolio, prices or a swap.</p>
              <div className="suggestions">
                {SUGGESTIONS.map((s) => (
                  <button key={s} type="button" className="chip" onClick={() => send(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {items.map((it) =>
            it.kind === "message" ? (
              <div key={it.message.id} className={`msg msg-${it.message.role}`}>
                <div className="msg-icon">
                  {it.message.role === "user" ? <User size={14} /> : <Bot size={14} />}
                </div>
                {it.message.role === "user" ? (
                  <div className="msg-text">{it.message.text}</div>
                ) : (
                  <Markdown text={it.message.text} />
                )}
              </div>
            ) : (
              <ToolCard key={it.record.id} record={it.record} />
            ),
          )}
          {running.map((name, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the same tool can run twice.
            <div key={`${name}-${i}`} className="tool-running">
              <span className="spinner" /> Running {name}…
            </div>
          ))}
          {live ? (
            <div className="msg msg-assistant">
              <div className="msg-icon">
                <Bot size={14} />
              </div>
              <Markdown text={live} />
            </div>
          ) : busy && running.length === 0 ? (
            <div className="tool-running">
              <span className="spinner" /> Thinking…
            </div>
          ) : null}
          <ErrorText error={error} />
        </div>
      </div>
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void send(draft);
        }}
      >
        <textarea
          value={draft}
          placeholder={busy ? "The agent is answering…" : "Message the agent"}
          rows={1}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send(draft);
            }
          }}
        />
        {busy ? (
          <Button
            variant="ghost"
            className="composer-btn"
            aria-label="Stop"
            onClick={() => api.interrupt(id).catch((err) => setError(err))}
          >
            <Square size={14} /> Stop
          </Button>
        ) : (
          <Button
            type="submit"
            variant="primary"
            className="composer-btn"
            aria-label="Send"
            busy={sending}
            disabled={!draft.trim()}
          >
            <ArrowUp size={16} />
          </Button>
        )}
      </form>
    </div>
  );
}
