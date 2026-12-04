import { KeyRound, ShieldCheck, Wallet } from "lucide-react";
import { useState } from "react";
import { api } from "../api.ts";
import { useApp } from "../state.tsx";
import { SecretsForm } from "./Settings.tsx";
import { Button, ErrorText, Field } from "./ui.tsx";

/** A rough strength hint. The daemon only refuses an empty password; scrypt does the rest. */
export function strength(pw: string): { score: 0 | 1 | 2 | 3; label: string } {
  if (!pw) return { score: 0, label: "Enter a password" };
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (pw.length >= 16 || (pw.length >= 12 && kinds >= 3)) return { score: 3, label: "Strong" };
  if (pw.length >= 10 && kinds >= 2) return { score: 2, label: "Fair: longer is better" };
  return { score: 1, label: "Weak: use 12+ characters or a passphrase" };
}

function Brand() {
  return (
    <div className="gate-brand">
      <Wallet size={22} />
      <span>EPU Chain Agent</span>
    </div>
  );
}

export function SignIn() {
  const { signedInWith } = useApp();
  const [password, setPassword] = useState("");
  const [unlock, setUnlock] = useState(false);
  const [minutes, setMinutes] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <div className="gate">
      <form
        className="gate-card"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.login(password);
            if (unlock) await api.unlock(password, minutes);
            setPassword("");
            signedInWith();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <h1>Sign in</h1>
        <p className="muted">Your keystore password opens the app on this computer.</p>
        <Field label="Keystore password">
          {(id) => (
            <input
              id={id}
              type="password"
              autoComplete="current-password"
              value={password}
              // biome-ignore lint/a11y/noAutofocus: the only field on the page.
              autoFocus
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <label className="check">
          <input type="checkbox" checked={unlock} onChange={(e) => setUnlock(e.target.checked)} />
          Also unlock for agent actions
        </label>
        {unlock ? (
          <Field label="Lock again after (minutes)">
            {(id) => (
              <input
                id={id}
                type="number"
                min={1}
                max={1440}
                value={minutes}
                onChange={(e) => setMinutes(Math.max(1, Number(e.target.value) || 1))}
              />
            )}
          </Field>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          className="gate-submit"
          busy={busy}
          disabled={!password}
        >
          Sign in
        </Button>
        <ErrorText error={error} />
      </form>
    </div>
  );
}

export function Setup() {
  const { signedInWith, refresh } = useApp();
  const [step, setStep] = useState<"keystore" | "secrets">("keystore");
  const [mode, setMode] = useState<"create" | "import">("create");
  const [name, setName] = useState("owner");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [forkOnly, setForkOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const s = strength(password);

  if (step === "secrets")
    return (
      <div className="gate">
        <div className="gate-card wide">
          <Brand />
          <h1>Connect your services</h1>
          <p className="muted">
            Keys are stored encrypted with your password. You can't read them back here, and the
            agent never sees them.
          </p>
          <SecretsForm compact />
          <Button variant="primary" className="gate-submit" onClick={() => signedInWith()}>
            Continue
          </Button>
        </div>
      </div>
    );

  return (
    <div className="gate">
      <form
        className="gate-card"
        onSubmit={async (e) => {
          e.preventDefault();
          if (password !== confirm) {
            setError(new Error("The passwords don't match."));
            return;
          }
          setBusy(true);
          setError(null);
          try {
            await api.setup({
              mode,
              name,
              password,
              forkOnly,
              ...(mode === "import" ? { privateKey: privateKey.trim() } : {}),
            });
            setPrivateKey("");
            await api.login(password);
            setPassword("");
            setConfirm("");
            await refresh();
            setStep("secrets");
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Brand />
        <h1>Set up your wallet</h1>
        <p className="muted">
          The key is kept in a Foundry keystore, encrypted with your password. The agent can propose
          transactions but never sign them.
        </p>
        <div className="segmented" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "create"}
            onClick={() => setMode("create")}
          >
            <ShieldCheck size={14} /> Create new
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "import"}
            onClick={() => setMode("import")}
          >
            <KeyRound size={14} /> Import key
          </button>
        </div>
        <Field label="Keystore name">
          {(id) => (
            <input
              id={id}
              value={name}
              pattern="[A-Za-z0-9._\-]{1,64}"
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </Field>
        {mode === "import" ? (
          <Field label="Private key" hint="32 bytes as 0x-prefixed hex. It is encrypted at once.">
            {(id) => (
              <input
                id={id}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={privateKey}
                onChange={(e) => setPrivateKey(e.target.value)}
              />
            )}
          </Field>
        ) : null}
        <Field
          label="Password"
          hint={
            <span className={`strength s${s.score}`}>
              <span className="bar" />
              {s.label}
            </span>
          }
        >
          {(id) => (
            <input
              id={id}
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <Field label="Confirm password">
          {(id) => (
            <input
              id={id}
              type="password"
              autoComplete="new-password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          )}
        </Field>
        <label className="check">
          <input
            type="checkbox"
            checked={forkOnly}
            onChange={(e) => setForkOnly(e.target.checked)}
          />
          Use this key only on local forks
        </label>
        <Button
          type="submit"
          variant="primary"
          className="gate-submit"
          busy={busy}
          disabled={!password || !confirm || (mode === "import" && !privateKey)}
        >
          {mode === "create" ? "Create wallet" : "Import wallet"}
        </Button>
        <ErrorText error={error} />
      </form>
    </div>
  );
}
