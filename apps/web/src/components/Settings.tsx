import { Tabs } from "@base-ui/react/tabs";
import { CircleCheck, CircleSlash, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  ApiError,
  api,
  type KeystoreView,
  type ModelConnection,
  type Policy,
  type SecretView,
} from "../api.ts";
import { short } from "../format.ts";
import { useApp } from "../state.tsx";
import { LocalModelSetup } from "./LocalModels.tsx";
import { Unavailable } from "./Sidebar.tsx";
import { Badge, Button, Empty, ErrorText, Field, PasswordForm } from "./ui.tsx";

function secretLabel(name: string): string {
  if (name === "uniswap.tradingApiKey") return "Uniswap Trading API key (optional)";
  if (name === "anthropic.apiKey") return "Anthropic API key";
  const rpc = /^rpc\.(.+)$/.exec(name);
  if (rpc) return `RPC URL · ${rpc[1]}`;
  const oa = /^openai\.(.+)\.apiKey$/.exec(name);
  if (oa) return `API key · endpoint ${oa[1]}`;
  return name;
}

function SecretRow({ s, onChange }: { s: SecretView; onChange: () => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  return (
    <li className="secret">
      <div className="secret-name">
        <span>{secretLabel(s.name)}</span>
        {s.set ? (
          <Badge tone="good">set {s.hint}</Badge>
        ) : s.name === "uniswap.tradingApiKey" ? (
          // Optional: without it, swaps route through Uniswap v3 pools, quoted onchain.
          <Badge tone="neutral">not set · swaps use Uniswap v3 pools</Badge>
        ) : (
          <Badge tone="warn">not set</Badge>
        )}
      </div>
      <form
        className="inline-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.setSecret(s.name, value.trim());
            setValue("");
            onChange();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={secretLabel(s.name)}
          placeholder={s.set ? "Replace…" : "Paste value"}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        <Button type="submit" busy={busy} disabled={!value.trim()}>
          Save
        </Button>
        {s.set ? (
          <button
            type="button"
            className="icon-btn"
            aria-label={`Delete ${secretLabel(s.name)}`}
            onClick={async () => {
              try {
                await api.deleteSecret(s.name);
                onChange();
              } catch (err) {
                setError(err);
              }
            }}
          >
            <Trash2 size={14} />
          </button>
        ) : null}
      </form>
      <ErrorText error={error} />
    </li>
  );
}

/** Write-only fields: values go in, only whether each is set (and its last characters) comes out. */
export function SecretsForm({
  compact,
  only,
}: {
  compact?: boolean;
  only?: (n: string) => boolean;
}) {
  const { refreshChains } = useApp();
  const [secrets, setSecrets] = useState<SecretView[]>([]);
  const load = useCallback(() => {
    api
      .secrets()
      .then(setSecrets)
      .catch(() => undefined);
  }, []);
  useEffect(load, [load]);
  // A chain can be used once its RPC URL is set, so the chain list follows every change here.
  const changed = useCallback(() => {
    load();
    refreshChains().catch(() => undefined);
  }, [load, refreshChains]);
  const shown = secrets.filter((s) => (only ? only(s.name) : true));
  return (
    <ul className={`secrets ${compact ? "compact" : ""}`}>
      {shown.map((s) => (
        <SecretRow key={s.name} s={s} onChange={changed} />
      ))}
    </ul>
  );
}

function Chains() {
  const { chains, refreshChains, refresh } = useApp();
  const [error, setError] = useState<unknown>(null);
  return (
    <div className="settings-section">
      <p className="muted small">
        Chain profiles come from the app and your config folder. Their RPC URLs are secrets.
      </p>
      <ul className="rows">
        {chains.map((c) => (
          <li key={c.id}>
            <div>
              <div>
                {c.name} <span className="muted small">#{c.chainId}</span>{" "}
                {c.fork ? <Badge tone="fork">fork</Badge> : null}
              </div>
              <div className="muted small">
                {c.id} · RPC {c.rpcSet ? "set" : "not set"} · Universal Router {c.router.version}{" "}
                {short(c.router.address)}
              </div>
            </div>
            {c.active ? (
              <Badge tone="good">active</Badge>
            ) : (
              <Button
                disabled={!c.rpcSet}
                onClick={async () => {
                  setError(null);
                  try {
                    await api.activateChain(c.id);
                    await Promise.all([refreshChains(), refresh()]);
                  } catch (e) {
                    setError(e);
                  }
                }}
              >
                Use
              </Button>
            )}
          </li>
        ))}
      </ul>
      <ErrorText error={error} />
    </div>
  );
}

function Keystores() {
  const { refresh } = useApp();
  const [list, setList] = useState<KeystoreView[]>([]);
  const [foundry, setFoundry] = useState<{ name: string; address: string }[]>([]);
  const [mode, setMode] = useState<"create" | "import" | "adopt">("create");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [forkOnly, setForkOnly] = useState(false);
  const [switching, setSwitching] = useState<string | null>(null);
  const [current, setCurrent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => {
    api
      .keystores()
      .then((r) => {
        setList(r.keystores);
        setFoundry(r.foundry);
      })
      .catch(() => undefined);
  }, []);
  useEffect(load, [load]);

  return (
    <div className="settings-section">
      <ul className="rows">
        {list.map((k) => (
          <li key={k.name}>
            <div>
              <div>
                {k.name} {k.forkOnly ? <Badge tone="fork">fork only</Badge> : null}
              </div>
              <div className="muted small mono">{k.address}</div>
            </div>
            {k.active ? (
              <Badge tone="good">active</Badge>
            ) : switching === k.name ? (
              <div className="stack">
                <input
                  type="password"
                  placeholder="Current wallet password"
                  aria-label="Current wallet password"
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                />
                <PasswordForm
                  label={`Password for ${k.name}`}
                  submit="Switch"
                  autoFocus={false}
                  action={async (pw) => {
                    await api.request("POST", "/api/owner/keystores/active", {
                      name: k.name,
                      currentPassword: current,
                      newPassword: pw,
                    });
                    setCurrent("");
                    setSwitching(null);
                    load();
                    await refresh();
                  }}
                />
              </div>
            ) : (
              <Button onClick={() => setSwitching(k.name)}>Make active</Button>
            )}
          </li>
        ))}
      </ul>
      <h4>Add a keystore</h4>
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.addKeystore({
              mode,
              name,
              password,
              forkOnly,
              ...(mode === "import" ? { privateKey: privateKey.trim() } : {}),
            });
            setName("");
            setPassword("");
            setPrivateKey("");
            load();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="segmented">
          {(["create", "import", "adopt"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} onClick={() => setMode(m)}>
              {m === "create" ? "Create" : m === "import" ? "Import key" : "From Foundry"}
            </button>
          ))}
        </div>
        {mode === "adopt" ? (
          foundry.length ? (
            <select
              aria-label="Foundry keystore"
              value={name}
              onChange={(e) => setName(e.target.value)}
            >
              <option value="">Choose a keystore…</option>
              {foundry.map((f) => (
                <option key={f.name} value={f.name}>
                  {f.name} ({short(f.address)})
                </option>
              ))}
            </select>
          ) : (
            <Empty>No other Foundry keystores found.</Empty>
          )
        ) : (
          <input
            aria-label="Name"
            placeholder="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        )}
        {mode === "import" ? (
          <input
            type="password"
            aria-label="Private key"
            placeholder="Private key (0x…)"
            autoComplete="off"
            value={privateKey}
            onChange={(e) => setPrivateKey(e.target.value)}
          />
        ) : null}
        <input
          type="password"
          aria-label="Keystore password"
          placeholder="Keystore password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <label className="check">
          <input
            type="checkbox"
            checked={forkOnly}
            onChange={(e) => setForkOnly(e.target.checked)}
          />
          Only on local forks
        </label>
        <Button type="submit" busy={busy} disabled={!name || !password}>
          Add
        </Button>
        <ErrorText error={error} />
      </form>
    </div>
  );
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * The Address Book, edited in the policy draft. Adding an entry is a loosening change, so saving
 * asks for the password; removing one is not.
 */
function AddressBook({ draft, setDraft }: { draft: Policy; setDraft: (p: Policy) => void }) {
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const recipients = draft.recipients ?? [];
  const add = () => {
    const a = address.trim();
    const l = label.trim();
    if (!l) return setError("Give the address a label.");
    if (!ADDRESS_RE.test(a)) return setError("Enter a 0x address of 40 hex digits.");
    if (recipients.some((r) => r.address.toLowerCase() === a.toLowerCase()))
      return setError("That address is already saved.");
    setError(null);
    setDraft({ ...draft, recipients: [...recipients, { address: a as `0x${string}`, label: l }] });
    setLabel("");
    setAddress("");
  };
  return (
    <>
      <h4>Address book</h4>
      <p className="muted small">
        Autopilot sends funds only to these addresses. A send anywhere else waits for you. Saving a
        new address asks for your password; removing one does not.
      </p>
      {recipients.length ? (
        <ul className="rows small address-book">
          {recipients.map((r) => (
            <li key={`${r.address}-${r.label}`}>
              <span>{r.label}</span>
              <span className="mono muted">{r.address}</span>
              <Button
                variant="ghost"
                aria-label={`Remove ${r.label}`}
                onClick={() =>
                  setDraft({ ...draft, recipients: recipients.filter((x) => x !== r) })
                }
              >
                <Trash2 size={13} />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">No saved recipients.</p>
      )}
      <form
        className="grid2 address-add"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <Field label="Label">
          {(id) => (
            <input
              id={id}
              value={label}
              maxLength={64}
              onChange={(e) => setLabel(e.target.value)}
            />
          )}
        </Field>
        <Field label="Address">
          {(id) => (
            <input
              id={id}
              className="mono"
              value={address}
              placeholder="0x…"
              onChange={(e) => setAddress(e.target.value)}
            />
          )}
        </Field>
        <div className="row-actions">
          <Button type="submit">Add to draft</Button>
          {error ? <span className="bad small">{error}</span> : null}
        </div>
      </form>
    </>
  );
}

function PolicyForm() {
  const { chains, refresh } = useApp();
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [draft, setDraft] = useState<Policy | null>(null);
  const [needPassword, setNeedPassword] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const load = useCallback(() => {
    api
      .policy()
      .then((p) => {
        setPolicy(p);
        setDraft(p);
      })
      .catch(setError);
  }, []);
  useEffect(load, [load]);
  if (!draft || !policy) return <ErrorText error={error} />;

  const save = async (password?: string) => {
    setError(null);
    setSaved(false);
    try {
      const p = await api.setPolicy(draft, password);
      setPolicy(p);
      setDraft(p);
      setNeedPassword(false);
      setSaved(true);
      await refresh();
    } catch (e) {
      if (e instanceof ApiError && e.code === "WrongPassword" && !password) setNeedPassword(true);
      else throw e;
    }
  };

  const numberField = (
    label: string,
    key: "perTxCapUsd" | "dailyCapUsd" | "autopilotDepositDailyUsd" | "maxSlippageBps",
    hint?: string,
  ) => (
    <Field label={label} hint={hint}>
      {(id) => (
        <input
          id={id}
          type="number"
          min={0}
          step="any"
          value={draft[key]}
          onChange={(e) => setDraft({ ...draft, [key]: Number(e.target.value) })}
        />
      )}
    </Field>
  );

  return (
    <div className="settings-section">
      <p className="muted small">
        Tightening a limit applies at once. Loosening one asks for your password. Agents may only
        tighten.
      </p>
      <div className="grid2">
        {numberField("Per-transaction limit (USD)", "perTxCapUsd")}
        {numberField("Daily limit (USD)", "dailyCapUsd")}
        {numberField(
          "Autopilot liquidity deposits a day (USD)",
          "autopilotDepositDailyUsd",
          "Deposits stay yours and count nothing toward the limits above; past this, they wait for you",
        )}
        {numberField("Maximum slippage (basis points)", "maxSlippageBps", "100 = 1%")}
        <Field
          label="Lock after (minutes)"
          hint="Empty keeps the wallet unlocked until you lock it"
        >
          {(id) => (
            <input
              id={id}
              type="number"
              min={1}
              value={draft.autoLockMinutes ?? ""}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  autoLockMinutes: e.target.value ? Math.max(1, Number(e.target.value)) : null,
                })
              }
            />
          )}
        </Field>
      </div>
      <h4>Allowed chains</h4>
      <div className="checks">
        {chains.map((c) => (
          <label key={c.id} className="check">
            <input
              type="checkbox"
              checked={draft.allowedChains.includes(c.id)}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  allowedChains: e.target.checked
                    ? [...draft.allowedChains, c.id]
                    : draft.allowedChains.filter((x) => x !== c.id),
                })
              }
            />
            {c.name} {c.fork ? <Badge tone="fork">fork</Badge> : null}
          </label>
        ))}
      </div>
      <h4>Allowed contracts</h4>
      <p className="muted small">
        The app signs only calls to contracts allowed here. Allowing one loosens your policy.
      </p>
      {chains
        .filter((c) => draft.allowedChains.includes(c.id) && c.contracts?.length)
        .map((c) => {
          const list = draft.allowedContracts[c.id] ?? [];
          const has = (a: string) => list.some((x) => x.toLowerCase() === a.toLowerCase());
          return (
            <fieldset key={c.id} className="contracts">
              <legend className="small">
                {c.name} · {(draft.allowedTokens[c.id] ?? []).length} tokens allowed
              </legend>
              {c.contracts?.map((k) => (
                <label key={k.address} className="check">
                  <input
                    type="checkbox"
                    checked={has(k.address)}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        allowedContracts: {
                          ...draft.allowedContracts,
                          [c.id]: e.target.checked
                            ? [...list, k.address as `0x${string}`]
                            : list.filter((x) => x.toLowerCase() !== k.address.toLowerCase()),
                        },
                      })
                    }
                  />
                  {k.name} <span className="mono muted small">{k.address}</span>
                </label>
              ))}
            </fieldset>
          );
        })}
      <AddressBook draft={draft} setDraft={setDraft} />
      {needPassword ? (
        <>
          <p className="warn small">This loosens your policy. Confirm with your password.</p>
          <PasswordForm submit="Save" action={(pw) => save(pw)} />
        </>
      ) : (
        <div className="row-actions">
          <Button
            variant="primary"
            disabled={JSON.stringify(draft) === JSON.stringify(policy)}
            onClick={() => save().catch(setError)}
          >
            Save policy
          </Button>
          <Button variant="ghost" onClick={() => setDraft(policy)}>
            Reset
          </Button>
          {saved ? <span className="good small">Saved</span> : null}
        </div>
      )}
      <ErrorText error={error} />
    </div>
  );
}

function Connections() {
  const [connections, setConnections] = useState<ModelConnection[] | null>(null);
  const [endpoints, setEndpoints] = useState<
    { sourceId: string; label: string; baseUrl: string }[]
  >([]);
  const [form, setForm] = useState({ sourceId: "", label: "", baseUrl: "", key: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [version, setVersion] = useState(0);

  const load = useCallback(() => {
    setConnections(null);
    api.connections().then(setConnections).catch(setError);
    api.endpoints().then(setEndpoints).catch(setError);
    setVersion((v) => v + 1);
  }, []);
  useEffect(load, [load]);

  return (
    <div className="settings-section">
      <h4>Model connections</h4>
      {connections === null ? <div className="muted small">Checking…</div> : null}
      <ul className="rows">
        {connections?.map((c) => (
          <li key={c.id}>
            <div className="conn-main">
              {c.available ? (
                <CircleCheck size={16} className="good" />
              ) : (
                <CircleSlash size={16} className="muted" />
              )}
              <div>
                <div>{c.label}</div>
                {c.available ? (
                  <div className="muted small">{c.status?.version ?? "ready"}</div>
                ) : (
                  <Unavailable c={c} onSignedIn={load} />
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
      <p className="muted small">
        Claude and ChatGPT subscriptions use your own signed-in CLI, and the app never reads their
        credentials. Codex keeps a sign-in just for this app, so your own Codex settings never reach
        the agent.
      </p>

      <h4>Anthropic API key</h4>
      <SecretsForm key={`a${version}`} only={(n) => n === "anthropic.apiKey"} />

      <h4>Local and OpenAI-compatible models</h4>
      <p className="muted small">
        Model servers on this computer are found at their usual ports. For another address or a
        hosted endpoint, use the form below. OMP runs these conversations.
      </p>
      <LocalModelSetup key={`l${version}`} onAdded={load} manual={false} hideAdded />
      <ul className="rows">
        {endpoints.map((e) => (
          <li key={e.sourceId}>
            <div>
              <div>{e.label}</div>
              <div className="muted small mono">{e.baseUrl}</div>
            </div>
            <button
              type="button"
              className="icon-btn"
              aria-label={`Remove ${e.label}`}
              onClick={() => api.removeEndpoint(e.sourceId).then(load).catch(setError)}
            >
              <Trash2 size={14} />
            </button>
          </li>
        ))}
      </ul>
      <SecretsForm key={`o${version}`} only={(n) => /^openai\./.test(n)} />
      <form
        className="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          try {
            await api.saveEndpoint({
              sourceId: form.sourceId,
              label: form.label,
              baseUrl: form.baseUrl,
            });
            if (form.key.trim())
              await api.setSecret(`openai.${form.sourceId}.apiKey`, form.key.trim());
            setForm({ sourceId: "", label: "", baseUrl: "", key: "" });
            load();
          } catch (err) {
            setError(err);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="grid2">
          <input
            aria-label="Endpoint id"
            placeholder="id (e.g. local)"
            pattern="[a-z0-9\-]+"
            value={form.sourceId}
            onChange={(e) => setForm({ ...form, sourceId: e.target.value })}
          />
          <input
            aria-label="Label"
            placeholder="Label"
            value={form.label}
            onChange={(e) => setForm({ ...form, label: e.target.value })}
          />
        </div>
        <input
          aria-label="Base URL"
          placeholder="Base URL, e.g. http://127.0.0.1:11434/v1"
          value={form.baseUrl}
          onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
        />
        <input
          type="password"
          aria-label="API key (optional)"
          placeholder="API key (optional)"
          autoComplete="off"
          value={form.key}
          onChange={(e) => setForm({ ...form, key: e.target.value })}
        />
        <Button type="submit" busy={busy} disabled={!form.sourceId || !form.label || !form.baseUrl}>
          Add endpoint
        </Button>
      </form>
      <ErrorText error={error} />
    </div>
  );
}

export function Settings() {
  return (
    <div className="page">
      <h2>Settings</h2>
      <Tabs.Root defaultValue="chains" className="tabs">
        <Tabs.List className="tab-list">
          <Tabs.Tab className="tab" value="chains">
            Chains
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="secrets">
            Secrets
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="keystores">
            Keystores
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="policy">
            Policy
          </Tabs.Tab>
          <Tabs.Tab className="tab" value="connections">
            Connections
          </Tabs.Tab>
        </Tabs.List>
        <Tabs.Panel value="chains">
          <Chains />
        </Tabs.Panel>
        <Tabs.Panel value="secrets">
          <div className="settings-section">
            <p className="muted small">
              Values are encrypted with your password and never shown again. The agent can't read
              them.
            </p>
            <SecretsForm />
          </div>
        </Tabs.Panel>
        <Tabs.Panel value="keystores">
          <Keystores />
        </Tabs.Panel>
        <Tabs.Panel value="policy">
          <PolicyForm />
        </Tabs.Panel>
        <Tabs.Panel value="connections">
          <Connections />
        </Tabs.Panel>
      </Tabs.Root>
    </div>
  );
}
