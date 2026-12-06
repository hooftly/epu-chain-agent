import type { HarnessId, SignInMethod } from "@epu-chain/shared";
import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type SignInState } from "../api.ts";
import { Button, ErrorText } from "./ui.tsx";

/** How often the UI asks whether a waiting sign-in finished. */
const POLL_MS = 2000;

/** A short link to read and type: host and path, without the scheme. */
const linkText = (url: string) => {
  const u = new URL(url);
  return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
};

/**
 * Sign a CLI in with its own login flow, started from the app (Req 7.8). The daemon runs the
 * CLI's login command and passes on only the link to open, and a one-time code when one is used.
 */
export function SignInButton({
  harness,
  name,
  onDone,
}: {
  harness: HarnessId;
  /** The CLI's name, as the owner knows it. */
  name: string;
  /** Called once the CLI reports it is signed in. */
  onDone: () => void;
}) {
  const [s, setS] = useState<SignInState>({ state: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // A sign-in started earlier, before this dialog was closed, is still shown.
  useEffect(() => {
    api
      .signInState(harness)
      .then(setS)
      .catch(() => undefined);
  }, [harness]);

  const waiting = s.state === "waiting";
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => {
      api
        .signInState(harness)
        .then((next) => {
          setS(next);
          if (next.state === "done") onDone();
        })
        .catch(setError);
    }, POLL_MS);
    return () => clearInterval(t);
  }, [waiting, harness, onDone]);

  const start = async (method: SignInMethod) => {
    setBusy(true);
    setError(null);
    try {
      const next = await api.startSignIn(harness, method);
      setS(next);
      if (next.state === "done") onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    setError(null);
    try {
      setS(await api.cancelSignIn(harness));
    } catch (e) {
      setError(e);
    }
  };

  if (s.state === "waiting" && s.method === "browser")
    return (
      <div className="sign-in">
        <a className="btn btn-primary" href={s.url} target="_blank" rel="noreferrer">
          Open the {name} sign-in page <ExternalLink size={13} />
        </a>
        <div className="muted small">
          Finish in a browser on this computer. This updates once {name} is signed in.
        </div>
        <div className="sign-in-actions">
          <button
            type="button"
            className="link-btn"
            disabled={busy}
            onClick={() => start("device")}
          >
            Use a one-time code instead
          </button>
          <button type="button" className="link-btn" onClick={cancel}>
            Cancel
          </button>
        </div>
        <ErrorText error={error} />
      </div>
    );
  if (s.state === "waiting")
    return (
      <div className="sign-in">
        {/* Not a list: rows of the connection lists style every item inside them. */}
        <div className="small sign-in-steps">
          <div>
            1. Open{" "}
            <a href={s.url} target="_blank" rel="noreferrer">
              {linkText(s.url)}
            </a>{" "}
            on any device and sign in.
          </div>
          <div>
            2. Enter this code: <code className="sign-in-code">{s.code}</code>
          </div>
        </div>
        <div className="muted small">
          The code works for 15 minutes. Enter it only on that page; nobody else should ask for it.
        </div>
        <div className="sign-in-actions">
          <button type="button" className="link-btn" onClick={cancel}>
            Cancel
          </button>
        </div>
        <ErrorText error={error} />
      </div>
    );
  return (
    <div className="sign-in">
      <Button busy={busy} onClick={() => start("browser")}>
        Sign in to {name}
      </Button>
      {s.state === "failed" ? <div className="small warn">{s.reason}</div> : null}
      <ErrorText error={error} />
    </div>
  );
}
