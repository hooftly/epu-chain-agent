# AI Attribution

This project uses AI coding tools under the direction of its human owner. The ETHGlobal rules ask entrants to say where AI was used; this page is kept current as work lands.

## Tools

- **Claude Code** (Anthropic), running Claude Opus 5.5. It is used for research, the specification, and implementation. Commits it wrote carry a `Claude-Session` trailer that links the working session.

## What was produced with AI, and how

Claude Code wrote the code, tests and documentation in this repository. The owner directed it, made every product and security decision listed below, reviewed the specification phase by phase and reviews each task group's pull request. The Harness checks recorded in [testing.md](testing.md) were driven through the real UI by a browser script Claude Code wrote, using the owner's own Claude sign-in and local model.

| Area | Files | How |
|---|---|---|
| Specification and plan | `docs/requirements.md`, `docs/design.md`, `docs/tasks.md` | Drafted by Claude Code from the owner's direction, reviewed and revised with the owner phase by phase. These are the spec and planning files the work followed. |
| Research behind the design | facts cited in `docs/design.md` | Claude Code read public Uniswap, Anthropic and OpenAI documentation, checked contract addresses onchain, and ran local probes of each agent CLI against a capture stub. |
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
| Project docs | `README.md`, `FEEDBACK.md`, `docs/testing.md`, this file | Written by Claude Code. |

Local review notes and probe scripts are kept out of the repository.

### Models used while testing

The app itself makes no model calls. During testing, conversations ran through a Claude subscription (Claude Code) and a local Inkling 2 Mini (OMP). Those models answered test prompts in the running app; they did not write code for this repository.

## Owner direction (summarized)

The specification follows these decisions by the project owner, in order:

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
