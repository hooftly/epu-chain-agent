# AI Attribution

This project uses AI coding tools under the direction of its human owner. The ETHGlobal rules ask entrants to say where AI was used; this page is kept current as work lands.

## Tools

- **Claude Code** (Anthropic), running Claude Opus 5.5. It is used for research, the specification, and implementation. Commits it wrote carry a `Claude-Session` trailer that links the working session.

## What was produced with AI, and how

| Area | Files | How |
|---|---|---|
| Specification | `docs/requirements.md`, `docs/design.md`, `docs/tasks.md` | Drafted by Claude Code from the owner's direction, reviewed and revised with the owner phase by phase. |
| Research behind the design | facts cited in `docs/design.md` | Claude Code read public Uniswap and Anthropic documentation, checked contract addresses onchain, and ran local tests of each agent CLI's settings. |
| Workspace scaffold | `package.json`, `tsconfig*.json`, `biome.json`, `.gitignore`, `packages/*`, `apps/*`, `.github/workflows/ci.yml` | Written by Claude Code. |
| Project docs | `README.md`, `FEEDBACK.md`, this file | Written by Claude Code. |

Later rows are added as each task group lands.

## Owner direction (summarized)

The specification follows these decisions by the project owner, in order:

1. Build from scratch an app that gives one natural-language interface to a portfolio and to Uniswap. Target the Uniswap track.
2. Support a local model (Inkling 2 Mini on a consumer GPU) as the main target. Also support API keys (Anthropic and OpenAI-compatible) and the user's own subscriptions through the vendors' unmodified CLIs. Stay within each vendor's terms.
3. Keep RPC endpoints and private keys away from the agent. Foundry keystores are acceptable.
4. Always use a password-protected keystore. Settings choose between approving every action and Autopilot within limits. The wallet can be unlocked from the UI, a CLI, or later a remote device.
5. Start with Ethereum mainnet. Adding another EVM chain should take configuration only.
6. Build no agent harness of our own: the app is a UI and tool server for existing agent CLIs. Claude Code serves Anthropic API keys, and OMP serves other OpenAI-compatible models.
7. Support Claude Code and Codex CLI; defer other CLIs. Use the Uniswap Trading API. Choose the license before submission.
8. Codex subagents must inherit the same restrictions as the main agent.
