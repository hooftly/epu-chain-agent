import type { SignInMethod, SignInState } from "@epu-chain/shared";

/** How long a started sign-in may wait for the owner. Codex's one-time codes last as long. */
export const SIGN_IN_MS = 15 * 60_000;
/** How long the CLI has to print where to sign in. */
const READY_MS = 20_000;
/** The most CLI output kept; older output is dropped. */
const MAX_OUTPUT = 16_384;

/** A CLI sign-in the owner starts from the app (Req 7.8). */
export interface SignIn {
  /** Start a sign-in, stopping any earlier one, and wait until the CLI shows where to finish it. */
  start(method: SignInMethod): Promise<SignInState>;
  state(): SignInState;
  /** Stop a sign-in that is still running. */
  cancel(): void;
}

export interface CliSignInOptions {
  /** The CLI's name, for messages. */
  name: string;
  /** The login command for a method, run unmodified. */
  command: (method: SignInMethod) => string[];
  env: () => Record<string, string>;
  /** Where to finish signing in, once the CLI's complete output lines hold all of it. */
  parse: (lines: string[], method: SignInMethod) => { url: string; code?: string } | null;
  /** Runs before each start (for example, to create the CLI's home). */
  prepare?: () => Promise<unknown>;
  limitMs?: number;
  readyMs?: number;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal colour codes start with ESC.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

/** The complete lines of CLI output as plain text: a last line still being written is left out. */
export function completeLines(output: string): string[] {
  return output.replace(ANSI, "").replace(/\r/g, "").split("\n").slice(0, -1);
}

interface Run {
  proc: Bun.Subprocess;
  timer: ReturnType<typeof setTimeout>;
  state: SignInState;
  output: string;
  /** Answers the start request; later calls do nothing. */
  answer: (s: SignInState) => void;
}

/**
 * Runs a CLI's own login command and passes on only where the owner finishes it. The CLI keeps its
 * credentials in its own home and the App never reads them (Req 7.2). One sign-in runs at a time;
 * it stops when it succeeds, fails, is cancelled, is replaced or runs out of time.
 */
export function cliSignIn(o: CliSignInOptions): SignIn {
  const limitMs = o.limitMs ?? SIGN_IN_MS;
  const readyMs = o.readyMs ?? READY_MS;
  let current: Run | null = null;
  let last: SignInState = { state: "none" };

  /** Settle a run with `s`, unless a newer start or a cancel already replaced it. */
  const end = (run: Run, s: SignInState) => {
    if (current !== run) return;
    current = null;
    clearTimeout(run.timer);
    run.proc.kill();
    last = s;
    run.answer(s);
  };

  return {
    state: () => current?.state ?? last,
    cancel() {
      if (current) end(current, { state: "none" });
    },
    async start(method) {
      if (current) end(current, { state: "none" });
      await o.prepare?.();
      const proc = Bun.spawn(o.command(method), {
        env: o.env(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      let answer: (s: SignInState) => void = () => undefined;
      const answered = new Promise<SignInState>((resolve) => {
        answer = resolve;
      });
      const run: Run = {
        proc,
        timer: setTimeout(
          () => end(run, { state: "failed", reason: `${o.name} did not show where to sign in` }),
          readyMs,
        ),
        state: { state: "none" },
        output: "",
        answer,
      };
      current = run;

      const read = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
          run.output = (run.output + decoder.decode(chunk, { stream: true })).slice(-MAX_OUTPUT);
          if (run.state.state === "waiting" || current !== run) continue;
          const where = o.parse(completeLines(run.output), method);
          if (!where) continue;
          clearTimeout(run.timer);
          run.timer = setTimeout(
            () => end(run, { state: "failed", reason: "The sign-in timed out. Start it again." }),
            limitMs,
          );
          run.state = { state: "waiting", method, ...where, expiresAt: Date.now() + limitMs };
          run.answer(run.state);
        }
      };
      void Promise.all([
        read(proc.stdout as ReadableStream<Uint8Array>),
        read(proc.stderr as ReadableStream<Uint8Array>),
      ])
        .catch(() => undefined)
        .then(() => proc.exited)
        .then((code) => {
          if (code === 0) return end(run, { state: "done" });
          const lines = completeLines(`${run.output}\n`)
            .map((l) => l.trim())
            .filter(Boolean);
          end(run, {
            state: "failed",
            reason: (lines.at(-1) ?? "").slice(0, 200) || `${o.name} sign-in exited with ${code}`,
          });
        });
      return answered;
    },
  };
}

/** Codex's sign-in pages. A link anywhere else is never passed on. */
const CODEX_AUTH_HOST = "auth.openai.com";

function codexAuthUrl(word: string): string | null {
  let u: URL;
  try {
    u = new URL(word);
  } catch {
    return null;
  }
  return u.protocol === "https:" && u.hostname === CODEX_AUTH_HOST && !u.username && !u.password
    ? u.href
    : null;
}

/**
 * Where `codex login` says to finish signing in: its first link on Codex's sign-in host and, with
 * `--device-auth`, the one-time code on the first line after the line that names it.
 */
export function parseCodexLogin(
  lines: string[],
  method: SignInMethod,
): { url: string; code?: string } | null {
  let url: string | null = null;
  let at = -1;
  for (const [i, line] of lines.entries()) {
    url = line.trim().split(/\s+/).map(codexAuthUrl).find(Boolean) ?? null;
    if (url) {
      at = i;
      break;
    }
  }
  if (!url) return null;
  if (method === "browser") return { url };
  const rest = lines.slice(at + 1);
  const label = rest.findIndex((l) => /one-time code/i.test(l));
  if (label < 0) return null;
  const code = rest
    .slice(label + 1)
    .map((l) => l.trim())
    .find(Boolean);
  return code && /^[A-Z0-9]{3,10}(-[A-Z0-9]{3,10})+$/.test(code) ? { url, code } : null;
}
