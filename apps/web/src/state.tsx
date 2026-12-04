import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { api, type ChainView, type ServerEvent, type StatusResponse } from "./api.ts";

export type Status = StatusResponse & { needsSetup?: boolean };
/** A view the Portfolio page can return to. */
export type Nav = { kind: "chat"; id: string | null } | { kind: "activity" } | { kind: "settings" };
export type View = Nav | { kind: "portfolio"; back: Nav | null };

/** The Portfolio page, returning to `from` (or to where `from` itself returns). */
export const portfolioFrom = (from: View): View => ({
  kind: "portfolio",
  back: from.kind === "portfolio" ? from.back : from,
});

interface AppState {
  status: Status | null;
  signedIn: boolean;
  chains: ChainView[];
  activeChain: ChainView | undefined;
  view: View;
  setView: (v: View) => void;
  refresh: () => Promise<void>;
  refreshChains: () => Promise<void>;
  signedInWith: () => void;
  signOut: () => void;
  /** Subscribe to daemon events; returns the unsubscribe function. */
  on: (listener: (e: ServerEvent) => void) => () => void;
  /** Whether the live event stream is connected. */
  live: boolean;
}

const Ctx = createContext<AppState | null>(null);

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp outside the provider");
  return v;
}

/** Re-run `fn` on every daemon event that `match` accepts. */
export function useEvents(match: (e: ServerEvent) => boolean, fn: (e: ServerEvent) => void) {
  const { on } = useApp();
  const ref = useRef({ match, fn });
  ref.current = { match, fn };
  useEffect(
    () =>
      on((e) => {
        if (ref.current.match(e)) ref.current.fn(e);
      }),
    [on],
  );
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [chains, setChains] = useState<ChainView[]>([]);
  const [view, setView] = useState<View>({ kind: "chat", id: null });
  const [live, setLive] = useState(false);
  const listeners = useRef(new Set<(e: ServerEvent) => void>());

  const refresh = useCallback(async () => {
    setStatus(await api.status());
  }, []);
  const refreshChains = useCallback(async () => {
    if (api.token) setChains(await api.chains());
  }, []);

  const signOut = useCallback(() => {
    api.token = null;
    setSignedIn(false);
    setChains([]);
    setView({ kind: "chat", id: null });
    void refresh();
  }, [refresh]);

  const signedInWith = useCallback(() => {
    setSignedIn(true);
    void refresh();
    void refreshChains();
  }, [refresh, refreshChains]);

  useEffect(() => {
    api.onUnauthorized = signOut;
    void refresh();
  }, [refresh, signOut]);

  // One event stream while signed in, reconnecting after a drop.
  useEffect(() => {
    if (!signedIn) return;
    const ctl = new AbortController();
    let stopped = false;
    const dispatch = (e: ServerEvent) => {
      if (e.type === "status" || e.type === "action") void refresh();
      for (const l of listeners.current) l(e);
    };
    (async () => {
      while (!stopped) {
        try {
          setLive(true);
          await api.events(dispatch, ctl.signal);
        } catch (err) {
          if ((err as { status?: number }).status === 401) {
            signOut();
            return;
          }
        }
        setLive(false);
        if (stopped) return;
        await new Promise((r) => setTimeout(r, 2000));
        // A sealed daemon closes the stream; status tells whether to sign in again.
        const s = await api.status().catch(() => null);
        if (s?.wallet === "sealed") {
          signOut();
          return;
        }
      }
    })();
    return () => {
      stopped = true;
      ctl.abort();
      setLive(false);
    };
  }, [signedIn, refresh, signOut]);

  const on = useCallback((l: (e: ServerEvent) => void) => {
    listeners.current.add(l);
    return () => listeners.current.delete(l);
  }, []);

  const activeChain = chains.find((c) => c.active);

  return (
    <Ctx.Provider
      value={{
        status,
        signedIn,
        chains,
        activeChain,
        view,
        setView,
        refresh,
        refreshChains,
        signedInWith,
        signOut,
        on,
        live,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}
