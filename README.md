# epu-chain-agent

Chat-driven Uniswap and portfolio app for EVM chains. Ask in plain language; an agent answers with deterministic onchain tools and prepares trades that you approve. Use a local model, an API key, or the agent CLI you already sign into. Keys never reach the agent.

> **Status:** in development for ETHGlobal Agentic Markets (From Scratch, Uniswap track). Nothing here is ready for real funds yet.

## How it works

- **Your agent, our tools.** Conversations run through an unmodified agent CLI:
  - Claude Code serves a Claude subscription or an Anthropic API key;
  - Codex CLI serves a ChatGPT subscription;
  - OMP serves any OpenAI-compatible endpoint, including a local model.

  Each one is started with its own tools turned off, so it can only use this app's tools over MCP.
- **Keys stay in the daemon.** RPC URLs and API keys sit in an encrypted vault, opened with your wallet password. API-key traffic goes through a local relay, so the agent process never holds the key.
- **Agents prepare, you sign.** The agent can quote and prepare a Uniswap swap. The daemon simulates it and checks it against your policy. It signs only when you approve, or when Autopilot is on and the swap fits your limits. Agents can tighten limits but never loosen them.
- **Uniswap.** Quotes and swaps come from the Uniswap Trading API, restricted to onchain routes and a pinned Universal Router. Prices, TWAPs and price history are read directly from Uniswap pools.

## Documentation

- [Requirements](docs/requirements.md)
- [Design](docs/design.md)
- [Implementation plan](docs/tasks.md)
- [AI attribution](docs/ai-attribution.md)
- [Uniswap developer feedback](FEEDBACK.md)

## Coming as the build lands

- Setup: Bun, Foundry, signing in to each agent CLI, local model
- Architecture and security model
- Demo on a mainnet fork
- Uniswap integration: exact files and lines

## License

To be chosen before submission.
