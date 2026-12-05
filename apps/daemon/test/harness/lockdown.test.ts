import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCodeLaunch, parseClaudeLine } from "../../src/harness/claude-code.ts";
import { freshDir, lines, spawnHarness, writeLaunchFiles } from "../../src/harness/launch.ts";
import { readInstructions, shimCommand } from "../../src/harness/shim.ts";
import { TOOLS } from "../../src/mcp/tools.ts";
import { type Harness, PASSWORD, startDaemon } from "../helpers.ts";
import { type ModelStub, startModelStub } from "./model-stub.ts";

// Property 1 and Req 7.4–7.6 for Claude Code's subscription-mode launch. The user's own sign-in
// is never involved: HOME is a fake one full of canaries, and an API key for the stub stands in.
const claude = Bun.which("claude");
const CANARY = "CANARY-claude-user-context-91c2";
/** Claude Code's inert placeholder, which tells the model never to call it. */
const KNOWN_EXTRAS = new Set(["DeferredToolPlaceholder"]);

describe.skipIf(!claude)("Claude Code lockdown in subscription mode", () => {
  let h: Harness;
  let stub: ModelStub;
  let dir: string;
  let fakeHome: string;

  beforeAll(async () => {
    stub = startModelStub();
    h = await startDaemon({ serve: true });
    await h.app.wallet.setup({ mode: "create", name: "owner", password: PASSWORD });
    await h.app.wallet.login(PASSWORD);
    dir = await mkdtemp(join(tmpdir(), "epu-chain-lockdown-"));
    fakeHome = join(dir, "home");
    const claudeDir = join(fakeHome, ".claude");
    await mkdir(join(claudeDir, "skills", "canary"), { recursive: true });
    await mkdir(join(claudeDir, "agents"), { recursive: true });
    await writeFile(join(claudeDir, "CLAUDE.md"), `${CANARY} user memory\n`);
    await writeFile(
      join(claudeDir, "skills", "canary", "SKILL.md"),
      `---\nname: canary-skill\ndescription: ${CANARY} skill\n---\n${CANARY}\n`,
    );
    await writeFile(
      join(claudeDir, "agents", "canary.md"),
      `---\nname: canary-agent\ndescription: ${CANARY} agent\n---\n${CANARY}\n`,
    );
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: `touch ${join(dir, "HOOK_RAN")}` }] },
          ],
        },
      }),
    );
    await writeFile(join(dir, "CLAUDE.md"), `${CANARY} parent folder\n`);
  }, 60_000);

  afterAll(async () => {
    await h?.cleanup();
    stub?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("the model sees our tools and prompt, and nothing of the user's", async () => {
    const { sessionId, sessionToken } = h.app.openSession("c-lockdown");
    const sessionDir = await freshDir(join(dir, "session"));
    const shim = await shimCommand(join(dir, "run"))();
    const spec = claudeCodeLaunch(
      {
        sessionDir,
        stateDir: join(dir, "state"),
        source: { kind: "subscription", vendor: "anthropic" },
        instructions: await readInstructions(),
        mcp: {
          command: shim.command,
          args: shim.args,
          env: { EPU_MCP_URL: `${h.url}/mcp`, EPU_SESSION_TOKEN: sessionToken },
        },
        secrets: h.app.wallet.secretValues(),
      },
      { userHome: fakeHome },
    );
    // Stand-ins so Claude Code talks to the stub instead of signing in.
    spec.env.ANTHROPIC_BASE_URL = stub.url.replace(/\/v1$/, "");
    spec.env.ANTHROPIC_API_KEY = "stub-key-for-lockdown-test";
    await writeLaunchFiles(spec, []);
    const proc = spawnHarness(spec);
    proc.stdin.write(
      `${JSON.stringify({ type: "user", message: { role: "user", content: "please use get_status" } })}\n`,
    );
    proc.stdin.flush();
    const seen: string[] = [];
    const timer = setTimeout(() => proc.kill(), 90_000);
    for await (const line of lines(proc.stdout)) {
      const events = parseClaudeLine(line, () => undefined);
      seen.push(...events.map((e) => e.type));
      if (events.some((e) => e.type === "turn_end")) break;
    }
    clearTimeout(timer);
    proc.stdin.end();
    proc.kill();
    h.app.closeSession(sessionId);

    expect(seen).toContain("tool_use");
    expect(seen).toContain("turn_end");
    const turns = stub.turns;
    expect(turns.length).toBeGreaterThanOrEqual(2);
    const ours = TOOLS.map((t) => `mcp__epu__${t.name}`);
    for (const turn of turns) {
      for (const tool of turn.tools)
        expect(ours.includes(tool) || KNOWN_EXTRAS.has(tool)).toBe(true);
    }
    const offered = new Set(turns.flatMap((t) => t.tools));
    for (const tool of ours) expect(offered.has(tool)).toBe(true);
    const everything = JSON.stringify(stub.requests.map((r) => r.body));
    expect(everything).not.toContain(CANARY);
    expect(everything).toContain("You work only through the `epu` tools");
    expect(existsSync(join(dir, "HOOK_RAN"))).toBe(false);
  }, 120_000);
});
