# AI Attribution

Note from Hooftly:  We live in a brand new age.  One can design, plan and execute things in days that used to take teams weeks.  This hackathon is about "Agentic Markets" and using agents to trade and interact onchain but the guidelines here state that using AI can get you disqualified.  I want to be clear...  I did not hand chisel a single line of syntax in this repo. In fact I never hand chisel any syntax anymore.  That age has been left behind.  This does not mean that the project was entirely built by AI...  What does that even meann in todays world?  Are we expected to hand write code and docs just because?  

Below is an attribution written by the AI itself.  We all know Claude won't lie for you.  I started by Planning with the AI and giving it a set of directives.  I have created my own Skills for spec building and project delivery that are used for this process.  The sepc docs created and used by this process are in the repo. This process took about 6 hours of back and forth and explaining where its assumptions were wrong and how we should be doing things. Once this spec is done the initial build becomes automated and I review every PR manually and with AI.  Only I can merge or approve PRs.


The ETHGlobal rules ask entrants to say where AI was used; this page is kept current as work lands.

## Tools

- **Claude Code** (Anthropic), running Claude Opus 5.5. It is used for research, the specification, implementation and code review.

## What was produced with AI, and how

The owner set the product, its architecture and its security model. Where the owner disagreed with Claude Code's proposals, the design changed; the main cases are listed under [Where the owner changed the design](#where-the-owner-changed-the-design).

Claude Code researched the platforms and protocols, wrote the specification from the owner's direction, and wrote the code, tests and documentation in this repository. The owner reviewed the specification phase by phase, tested the running app throughout, and reviews and merges every pull request. The Harness checks recorded in [testing.md](testing.md) were driven through the real UI by a browser script Claude Code wrote, using the owner's own Claude sign-in and local model.

| Area | Files | How |
|---|---|---|
| Specification and plan | `docs/requirements.md`, `docs/design.md`, `docs/tasks.md` | Written by Claude Code from the owner's direction and reviewed with the owner phase by phase. The architecture and security model are the owner's. Several sections were rewritten after the owner rejected a proposal; see below. These are the spec and planning files the work followed. |
| Research behind the design | facts cited in `docs/design.md` | Claude Code read public Uniswap, Anthropic and OpenAI documentation, checked contract addresses onchain, and ran local probes of each agent CLI against a capture stub. The owner asked for the agent CLI probes before the design was settled. |
| Workspace and CI | `package.json`, `tsconfig*.json`, `biome.json`, `bunfig.toml`, `.gitignore`, `.github/workflows/ci.yml` | Written by Claude Code. |
| Shared schemas and chain profiles | `packages/shared`, `packages/chain`, `chains/*.json` | Written by Claude Code. Addresses were checked onchain. |
| Policy engine | `packages/policy` | Written by Claude Code, with property tests for the ordering rules. |
| Uniswap integration | `packages/uniswap` | Written by Claude Code. Trading API behaviour was checked against live responses; see [FEEDBACK.md](../FEEDBACK.md). For the direct route (`direct.ts`), the Universal Router's input layout was checked against a recorded Trading API swap and the router's public source, and each swap shape was confirmed on a fork. |
| Daemon | `apps/daemon` (server, owner routes, vault and wallet, sign pipeline, MCP tools, model relay, Harness adapters) | Written by Claude Code. |
| Agent instructions | `apps/daemon/src/harness/instructions.md` | Written by Claude Code. This is the prompt the app gives every Harness. |
| MCP shim, CLI, web UI | `apps/shim`, `apps/cli`, `apps/web` | Written by Claude Code. |
| Demo script | `scripts/demo-fork.ts` | Written by Claude Code. |
| Desktop app | `apps/desktop`, `scripts/desktop-bundle.ts`, `apps/daemon/src/assets.ts` | Written by Claude Code. The icon is Lucide's wallet glyph (ISC license), the one the web UI already uses. |
| Tests | every `test/` and `e2e/` folder | Written by Claude Code, including the canary, lockdown and fork tests. |
| Code review | whole repository | Separate Claude Code sessions reviewed several branches, and confirmed findings were fixed on those branches. At the owner's request, Claude Code also reviewed the whole codebase for unused code and code smells, which led to two cleanup pull requests. |
| Project docs | `README.md`, `FEEDBACK.md`, `llms.txt`, `docs/testing.md`, this file | Written by Claude Code. |

Local review notes and probe scripts are kept out of the repository.

### Models used while testing

The app itself makes no model calls. During testing, conversations ran through a Claude subscription (Claude Code) and a local Inkling 2 Mini (OMP). Those models answered test prompts in the running app; they did not write code for this repository.

## Where the owner changed the design

Each item names what Claude Code proposed and what the owner decided instead.

- **No agent loop of our own.** The first requirements draft gave the app a built-in agent loop for local models and API keys. The owner ruled it out: the app is a UI, a tool server and a signer for agent CLIs the user already has. Every conversation runs through one of them (Req 6).
- **Which CLI runs which model.** Claude Code planned to run every API key through OMP. The owner set the rule instead: an Anthropic-format API serves only Claude, so it runs through Claude Code; OMP runs any OpenAI-compatible model, local ones included; and a subscription is used only through its vendor's own CLI, to stay within each vendor's terms.
- **Harness lockdown checked before the design was settled.** The design draft left "the flags that strip built-in tools" as something to confirm during the build. The owner asked for a check first of what each agent CLI can and cannot restrict. The probes that followed set each CLI's launch settings and became the lockdown test. The owner also required that Codex subagents inherit the same restrictions, or the Codex connection is disabled.
- **No pool TWAPs.** The design valued the spending caps with a 30-minute pool TWAP, and the first liquidity work checked deposits against one. The owner rejected pool TWAPs as friction that adds attack surface: "this is what quotes and slippage are for." Swaps and caps now use quotes. For deposits, where the pool's own price is at stake, the owner asked for tools to judge a pool. The app compares the pool's price with quoted market prices (`check_pool`), and Autopilot has a daily deposit limit.
- **Liquidity management instead of extras.** For the wallet tools, Claude Code suggested read-only LP positions, conditional swaps and gas costs in USD. The owner declined these and asked for full Uniswap LP management on v3 and v4.

## What the owner found by using the app

The owner ran the app throughout the build. These problems were found that way, and each fix was made at the owner's direction:

- The chain list did not pick up an RPC URL saved in Secrets until the app restarted.
- The wallet panel showed only some holdings, with no sign that others were missing. This led to the Portfolio page and the "View all" button.
- Nothing in the app showed how to connect a local model, although a local model was the main target. This led to finding model servers on the same computer and adding one in one click.
- A liquidity position the owner asked for was refused because the v4 position manager was not in the allowed contracts, and the only fix was in Settings. This led to Approve once / Always allow on the approval card.
- A local model said two liquidity removals were still waiting for approval after the owner had approved them and they had confirmed. It answered from what it remembered. This led to the status of each proposal being sent to the agent with the owner's next message.
- Codex was signed in on the owner's computer, but the app listed it as not signed in and pointed to a terminal command the desktop app does not include. The app keeps a Codex home of its own on purpose, so this led to the **Sign in to Codex** button. The first version dimmed the whole row, so the working sign-in button looked disabled; only the row's name and icon are dimmed now.
- On a wide window, Activity filled less than half of the middle column and broke short words such as "daemon" over several lines. It now uses the whole column, and only the detail column wraps.

## Owner direction (summarized)

The specification and the work since follow these decisions by the project owner, in order:

1. Build from scratch an app that gives one natural-language interface to a portfolio and to Uniswap. Target the Uniswap track.
2. Support a local model (Inkling 2 Mini on a consumer GPU) as the main target. Also support API keys (Anthropic and OpenAI-compatible) and the user's own subscriptions through the vendors' unmodified CLIs. Stay within each vendor's terms.
3. Keep RPC endpoints and private keys away from the agent. Foundry keystores are acceptable.
4. Always use a password-protected keystore. Settings choose between approving every action and Autopilot within limits. The wallet can be unlocked from the UI, a CLI, or later a remote device.
5. Start with Ethereum mainnet. Adding another EVM chain should take configuration only.
6. Build no agent harness of our own: the app is a UI and tool server for existing agent CLIs. Claude Code serves Anthropic API keys, and OMP serves other OpenAI-compatible models.
7. Support Claude Code and Codex CLI; defer other CLIs. Use the Uniswap Trading API. Choose the license before submission.
8. Codex subagents must inherit the same restrictions as the main agent; if they cannot, the Codex connection is disabled.
9. Defer Antigravity CLI support until after the hackathon.
10. Add a Linux desktop app built with Tauri 2, packaged as a `.deb` and an AppImage. Closing it stops the daemon it started. A daemon started from a terminal is left running.
11. Let users without a Trading API key swap too: use the Trading API when a key is set, and otherwise quote Uniswap pools onchain and build the swap in the app.
12. Show the whole portfolio on its own page, linked from the left column, and make the wallet panel say when it lists only some holdings, with a button to that page.
13. Give the agent wallet tools with `cast`'s abilities: reads, sends, wraps, revokes and contract calls. Sends may go to other addresses; Autopilot sends only to an address book the owner keeps. A contract call always waits for the owner.
14. Let the agent manage Uniswap liquidity positions on v3 and v4. The app builds the transactions itself, and deposits into positions do not count toward the spending caps.
15. Use no pool TWAPs. Swaps rely on the quote and the slippage limit, and the caps value each outflow with a quote. Protect liquidity deposits with a check against quoted market prices, a tool the agent can use to judge a pool, and a daily limit on deposits Autopilot signs.
16. Test direct execution on mainnet forks, which always use the onchain route. The owner tests the Trading API route on mainnet by hand.
17. Review the whole codebase for unused code and code smells, and remove what the review finds.
18. Make local models usable from the app: find model servers running on the same computer, and add one in one click.
19. When an action is blocked only because the policy's lists leave something out, let the owner approve it once or always allow it. Always allow saves the setting.
20. Size v4 deposits the way v3 deposits are sized, from the amounts at the current price, so a deposit uses close to the amount asked for.
21. Show each pool's swaps, volume and fees over the last day when the agent looks for pools, and estimate a deposit's share of the fees.
22. Ship the Bun the daemon runs on inside the desktop packages.
23. Give the agent the current status of its proposals with the owner's next message, and never let it report a status from memory.
24. Let the owner pick the model for a Claude or ChatGPT subscription conversation.
25. Start Codex's sign-in from a button in the app instead of a terminal command.
26. License the project under MIT.
27. Add an `llms.txt`, since agents screen the entries before a judge sees them.
