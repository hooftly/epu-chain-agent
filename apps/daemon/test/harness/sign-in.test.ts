import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelConnection, SignInState } from "@epu-chain/shared";
import { codexAdapter } from "../../src/harness/codex.ts";
import { cliSignIn, completeLines, parseCodexLogin } from "../../src/harness/sign-in.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";

const ESC = "\u001b";
const c = (n: number, s: string) => `${ESC}[${n}m${s}${ESC}[0m`;

/** What Codex 0.173.0 prints for `codex login --device-auth`, colours included (code changed). */
const DEVICE = [
  "",
  `Welcome to Codex [v${c(90, "0.173.0")}]`,
  c(90, "OpenAI's command-line coding agent"),
  "",
  "Follow these steps to sign in with ChatGPT using device code authorization:",
  "",
  "1. Open this link in your browser and sign in to your account",
  `   ${c(94, "https://auth.openai.com/codex/device")}`,
  "",
  `2. Enter this one-time code ${c(90, "(expires in 15 minutes)")}`,
  `   ${c(94, "ABCD-12345")}`,
  "",
  c(
    90,
    "Continue only if you started this login in Codex. If a website or another person gave you this code, cancel.",
  ),
  "",
].join("\n");

/** What it prints for `codex login` with no display to open a browser on (state changed). */
const BROWSER = [
  "Starting local login server on http://localhost:1455.",
  "If your browser did not open, navigate to this URL to authenticate:",
  "",
  "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=xyz",
  "",
  "On a remote or headless machine? Use `codex login --device-auth` instead.",
  "",
].join("\n");

describe("reading where Codex says to sign in", () => {
  test("the browser link and the device link with its one-time code, colours removed", () => {
    expect(parseCodexLogin(completeLines(BROWSER), "browser")).toEqual({
      url: "https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=xyz",
    });
    expect(parseCodexLogin(completeLines(DEVICE), "device")).toEqual({
      url: "https://auth.openai.com/codex/device",
      code: "ABCD-12345",
    });
  });

  test("nothing is passed on until the lines holding it are complete", () => {
    const cut = DEVICE.indexOf("ABCD-12345") + 6;
    expect(parseCodexLogin(completeLines(DEVICE.slice(0, cut)), "device")).toBeNull();
    const url = BROWSER.indexOf("state=xyz") + 6;
    expect(parseCodexLogin(completeLines(BROWSER.slice(0, url)), "browser")).toBeNull();
  });

  test("a link anywhere but Codex's sign-in host, or a code that is not one, is never passed on", () => {
    for (const bad of [
      "http://auth.openai.com/codex/device",
      "https://auth.openai.com.example.net/codex/device",
      "https://user@auth.openai.com/codex/device",
      "https://example.com/?u=https://auth.openai.com/",
    ])
      expect(parseCodexLogin([`Open ${bad}`, ""], "browser")).toBeNull();
    expect(
      parseCodexLogin(
        [
          "https://auth.openai.com/codex/device",
          "Enter this one-time code",
          "   go to evil.example",
        ],
        "device",
      ),
    ).toBeNull();
  });
});

/**
 * A stand-in for the Codex CLI. `login` prints what Codex prints (from files next to it), then
 * waits for `approve` in its home, as if the owner finished in the browser. A `mode` file in its
 * home changes what it does.
 */
const FAKE = `#!/bin/sh
case "$1" in
  --version) echo "codex-cli 0.173.0" ;;
  debug) echo '{"models":[]}' ;;
  login)
    if [ "$2" = "status" ]; then
      [ -f "$CODEX_HOME/signed-in" ] && { echo "Logged in using ChatGPT"; exit 0; }
      echo "Not logged in"; exit 1
    fi
    env > "$CODEX_HOME/login-env"
    case "$(cat "$CODEX_HOME/mode" 2>/dev/null)" in
      silent) while :; do sleep 0.05; done ;;
      fail) echo "Error: port 127.0.0.1:1455 is already in use" >&2; exit 1 ;;
      elsewhere) printf 'Open https://auth.example.com/codex/device\\n'; while :; do sleep 0.05; done ;;
    esac
    if [ "$2" = "--device-auth" ]; then cat "$(dirname "$0")/device.txt"
    else cat "$(dirname "$0")/browser.txt"; fi
    while [ ! -f "$CODEX_HOME/approve" ]; do sleep 0.05; done
    touch "$CODEX_HOME/signed-in"; echo "Successfully logged in"; exit 0 ;;
  *) exit 0 ;;
esac
`;

/** Write the stand-in and the output it prints into `dir`; returns its path. */
async function writeFake(dir: string): Promise<string> {
  await writeFile(join(dir, "device.txt"), DEVICE);
  await writeFile(join(dir, "browser.txt"), BROWSER);
  const fake = join(dir, "codex");
  await writeFile(fake, FAKE, { mode: 0o755 });
  return fake;
}

describe("signing Codex in from the app", () => {
  let dir: string;
  let fake: string;
  let codexHome: string;
  let userHome: string;
  const temps: string[] = [];

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "epu-sign-in-"));
    temps.push(dir);
    fake = await writeFake(dir);
    codexHome = join(dir, "codex-home");
    userHome = join(dir, "codex-user-home");
  });
  afterAll(async () => {
    for (const d of temps) await rm(d, { recursive: true, force: true });
  });

  const fresh = async () => {
    for (const f of ["mode", "approve", "signed-in", "login-env"])
      await rm(join(codexHome, f), { force: true });
  };
  const until = async (s: { state(): SignInState }, state: SignInState["state"]) => {
    for (let i = 0; i < 200 && s.state().state !== state; i++) await Bun.sleep(10);
    return s.state();
  };

  test("Codex's own login runs in the app's Codex home and the owner finishes it", async () => {
    await fresh();
    const codex = codexAdapter({ command: fake, codexHome, userHome, skipCheck: true });
    expect((await codex.status()).signedIn).toBe(false);
    const signIn = codex.signIn;
    if (!signIn) throw new Error("Codex has a sign-in");

    process.env.DISPLAY = ":99";
    let shown: SignInState;
    try {
      shown = await signIn.start("device");
    } finally {
      delete process.env.DISPLAY;
    }
    expect(shown).toMatchObject({
      state: "waiting",
      method: "device",
      url: "https://auth.openai.com/codex/device",
      code: "ABCD-12345",
    });
    expect(signIn.state()).toEqual(shown);

    // Codex runs with the app's homes and the Daemon's minimal environment: with no display it
    // prints its link instead of opening a browser.
    const env = await readFile(join(codexHome, "login-env"), "utf8");
    expect(env).toContain(`CODEX_HOME=${codexHome}\n`);
    expect(env).toContain(`HOME=${userHome}\n`);
    expect(env).not.toContain("DISPLAY=");

    await writeFile(join(codexHome, "approve"), "");
    expect(await until(signIn, "done")).toEqual({ state: "done" });
    expect((await codex.status()).signedIn).toBe(true);
  });

  test("the browser sign-in passes on its link; cancelling stops Codex", async () => {
    await fresh();
    const codex = codexAdapter({ command: fake, codexHome, userHome, skipCheck: true });
    const signIn = codex.signIn;
    if (!signIn) throw new Error("Codex has a sign-in");
    const shown = await signIn.start("browser");
    expect(shown).toMatchObject({ state: "waiting", method: "browser" });
    expect(shown.state === "waiting" && shown.url).toStartWith(
      "https://auth.openai.com/oauth/authorize?",
    );
    expect(shown.state === "waiting" && shown.code).toBeUndefined();

    signIn.cancel();
    expect(signIn.state()).toEqual({ state: "none" });
    await writeFile(join(codexHome, "approve"), "");
    await Bun.sleep(200);
    expect(existsSync(join(codexHome, "signed-in"))).toBe(false);
  });

  test("a second start replaces the first, which is answered as stopped", async () => {
    await fresh();
    const codex = codexAdapter({ command: fake, codexHome, userHome, skipCheck: true });
    const signIn = codex.signIn;
    if (!signIn) throw new Error("Codex has a sign-in");
    await writeFile(join(codexHome, "mode"), "silent");
    const first = signIn.start("browser");
    await Bun.sleep(100);
    await rm(join(codexHome, "mode"));
    const second = await signIn.start("device");
    expect(await first).toEqual({ state: "none" });
    expect(second).toMatchObject({ state: "waiting", method: "device" });
    signIn.cancel();
  });

  test("a failure, a link elsewhere, silence and the time limit each end the sign-in", async () => {
    await fresh();
    const run = (limitMs = 60_000) =>
      cliSignIn({
        name: "Codex",
        command: (m) => [fake, "login", ...(m === "device" ? ["--device-auth"] : [])],
        env: () => ({ PATH: process.env.PATH ?? "", CODEX_HOME: codexHome }),
        parse: parseCodexLogin,
        readyMs: 400,
        limitMs,
      });

    await writeFile(join(codexHome, "mode"), "fail");
    expect(await run().start("browser")).toEqual({
      state: "failed",
      reason: "Error: port 127.0.0.1:1455 is already in use",
    });

    await writeFile(join(codexHome, "mode"), "elsewhere");
    expect(await run().start("device")).toEqual({
      state: "failed",
      reason: "Codex did not show where to sign in",
    });

    await writeFile(join(codexHome, "mode"), "silent");
    expect(await run().start("device")).toEqual({
      state: "failed",
      reason: "Codex did not show where to sign in",
    });

    await rm(join(codexHome, "mode"));
    const timed = run(300);
    expect((await timed.start("browser")).state).toBe("waiting");
    expect(await until(timed, "failed")).toEqual({
      state: "failed",
      reason: "The sign-in timed out. Start it again.",
    });
  });
});

describe("sign-in routes", () => {
  let h: Harness;
  let owner: string;
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "epu-sign-in-routes-"));
    const fake = await writeFake(dir);
    h = await startDaemon({
      adapters: [
        codexAdapter({
          command: fake,
          codexHome: join(dir, "codex-home"),
          userHome: join(dir, "codex-user-home"),
          skipCheck: true,
        }),
      ],
    });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    owner = h.app.tokens.issue("owner");
  });
  afterAll(async () => {
    await h.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  test("the owner starts, follows and finishes a Codex sign-in; the connection then opens", async () => {
    const before = await (await h.call("GET", "/api/owner/connections", { token: owner })).json();
    expect(before).toMatchObject([
      { id: "chatgpt-subscription", available: false, reason: "notSignedIn", canSignIn: true },
    ]);

    const started = await h.call("POST", "/api/owner/sign-in/codex", {
      token: owner,
      body: { method: "device" },
    });
    expect(started.status).toBe(200);
    expect(await started.json()).toMatchObject({ state: "waiting", code: "ABCD-12345" });
    const now = await h.call("GET", "/api/owner/sign-in/codex", { token: owner });
    expect(await now.json()).toMatchObject({ state: "waiting", method: "device" });

    await writeFile(join(dir, "codex-home", "approve"), "");
    let state = "";
    for (let i = 0; i < 200 && state !== "done"; i++) {
      await Bun.sleep(10);
      const r = await h.call("GET", "/api/owner/sign-in/codex", { token: owner });
      state = ((await r.json()) as SignInState).state;
    }
    expect(state).toBe("done");
    const after = (await (
      await h.call("GET", "/api/owner/connections", { token: owner })
    ).json()) as ModelConnection[];
    expect(after).toMatchObject([{ id: "chatgpt-subscription", available: true }]);
    expect(after[0]?.canSignIn).toBeUndefined();
  });

  test("cancelling answers with no sign-in", async () => {
    await h.call("POST", "/api/owner/sign-in/codex", { token: owner, body: { method: "browser" } });
    const r = await h.call("DELETE", "/api/owner/sign-in/codex", { token: owner });
    expect(await r.json()).toEqual({ state: "none" });
  });

  test("only the owner, only a known Harness with a sign-in, and only a known method", async () => {
    expect((await h.call("GET", "/api/owner/sign-in/codex")).status).toBe(401);
    expect(
      (await h.call("POST", "/api/owner/sign-in/codex", { body: { method: "device" } })).status,
    ).toBe(401);
    expect((await h.call("GET", "/api/owner/sign-in/gemini", { token: owner })).status).toBe(400);
    expect((await h.call("GET", "/api/owner/sign-in/omp", { token: owner })).status).toBe(400);
    expect(
      (
        await h.call("POST", "/api/owner/sign-in/codex", {
          token: owner,
          body: { method: "password" },
        })
      ).status,
    ).toBe(400);
  });
});
