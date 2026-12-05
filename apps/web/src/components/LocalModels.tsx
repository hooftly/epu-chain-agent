import { Server } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api, type LocalModels } from "../api.ts";
import { baseUrlFrom } from "../format.ts";
import { Button, ErrorText } from "./ui.tsx";

const OMP_URL = "https://github.com/can1357/oh-my-pi";

/** A short endpoint id made from `name` that no saved endpoint uses yet. */
function freeId(name: string, taken: string[]): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "local";
  let id = base;
  for (let i = 2; taken.includes(id); i++) id = `${base}-${i}`;
  return id;
}

/**
 * Model servers found on this computer, each one click from being a connection. With `manual`,
 * also a box for a server at any other address. With `hideAdded`, servers already saved are left
 * to the list of saved endpoints.
 */
export function LocalModelSetup({
  onAdded,
  manual = true,
  hideAdded = false,
}: {
  onAdded: () => void;
  manual?: boolean;
  hideAdded?: boolean;
}) {
  const [found, setFound] = useState<LocalModels | null>(null);
  const [looking, setLooking] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [error, setError] = useState<unknown>(null);

  const look = useCallback(() => {
    setLooking(true);
    setError(null);
    api
      .localModels()
      .then(setFound)
      .catch(setError)
      .finally(() => setLooking(false));
  }, []);
  useEffect(look, [look]);

  const add = async (key: string, idBase: string, label: string, baseUrl: string) => {
    setBusy(key);
    setError(null);
    try {
      const saved = await api.endpoints();
      const ids = saved.map((e) => e.sourceId);
      await api.saveEndpoint({ sourceId: freeId(idBase, ids), label, baseUrl });
      setAddress("");
      onAdded();
      look();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const omp = found?.omp;
  const shown = found?.servers.filter((s) => !(hideAdded && s.sourceId)) ?? [];
  return (
    <div className="local-models">
      {omp && (!omp.installed || !omp.meetsMinimum) ? (
        <p className="small warn">
          {omp.installed
            ? `OMP${omp.version ? ` ${omp.version}` : ""} is older than this app supports. Update it from `
            : "Local models run through OMP, which is not installed. Install it from "}
          <a href={OMP_URL} target="_blank" rel="noreferrer">
            its project page
          </a>
          , then look again.
        </p>
      ) : null}
      {found && omp === null ? (
        <p className="muted small">This build can't run local models.</p>
      ) : null}
      {found === null && looking ? (
        <div className="muted small">Looking for model servers on this computer…</div>
      ) : null}
      {shown.length > 0 ? (
        <ul className="rows">
          {shown.map((s) => (
            <li key={s.baseUrl}>
              <div className="conn-main">
                <Server size={16} className="muted" />
                <div>
                  <div>{s.name}</div>
                  <div className="muted small">
                    <span className="mono">{s.baseUrl}</span> ·{" "}
                    {s.models.length === 1 ? s.models[0] : `${s.models.length} models`}
                  </div>
                </div>
              </div>
              {s.sourceId ? (
                <span className="muted small">Added</span>
              ) : (
                <Button
                  variant="primary"
                  busy={busy === s.baseUrl}
                  onClick={() => add(s.baseUrl, s.name, s.name, s.baseUrl)}
                >
                  Add
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {found && found.servers.length === 0 ? (
        <p className="muted small">
          No model server answered on this computer. Looked for{" "}
          {found.looked.map((l) => `${l.name} (port ${l.port})`).join(", ")}.
        </p>
      ) : null}
      {manual ? (
        <form
          className="inline-form local-form"
          onSubmit={(e) => {
            e.preventDefault();
            const baseUrl = baseUrlFrom(address);
            const host = URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;
            add("manual", "local", `Model server at ${host}`.slice(0, 60), baseUrl);
          }}
        >
          <input
            aria-label="Model server address"
            placeholder="Another address, e.g. 127.0.0.1:11434"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
          <Button type="submit" busy={busy === "manual"} disabled={!address.trim()}>
            Add
          </Button>
        </form>
      ) : null}
      <button type="button" className="link-btn" onClick={look} disabled={looking}>
        {looking && found ? "Looking…" : "Look again"}
      </button>
      <ErrorText error={error} />
    </div>
  );
}
