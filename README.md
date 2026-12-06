# epu-chain-agent

A chat-driven Uniswap and portfolio app for EVM chains. Ask in plain language, and an agent answers using deterministic onchain tools. It can also prepare trades, which you approve. You can run it on a local model, an API key, or the agent CLI you already sign in to. Keys never reach the agent.

> **Status:** built for ETHGlobal Agentic Markets (From Scratch, Uniswap track). It has been exercised on a local fork of Ethereum mainnet, not with real funds. Use a fork-only keystore for anything you try.

## What it does

- **Ask about your wallet and the market.**
  - "What do I hold?" returns balances valued in USD from Uniswap pools.
  - "Chart ETH over the last week" plots price history read from a Uniswap pool.
  - "Which pools trade PEPE?" finds the token's pools.
- **Trade by asking.** "Swap 0.5 ETH for USDC" gets a quote from the Uniswap Trading API.
  - No Trading API key? The app quotes Uniswap v3 pools onchain and builds the swap itself (the direct route). A local fork always uses the direct route, since the Trading API routes against live mainnet.
  - The app builds every transaction the swap needs, decodes each one and simulates them together.
  - It checks the result against your limits, then shows you an approval card.
- **Use your wallet by asking.** The agent has the everyday parts of Foundry's `cast`, as tools rather than a shell:
  - read balances, contract views, transactions, ENS names and your allowances;
  - send ETH or a token to an address or ENS name, wrap and unwrap ETH, and revoke an allowance;
  - call any contract function. A call always waits for your click, even on Autopilot.
  - Every one of these goes through the same simulation, policy check and approval card as a swap.
- **See your Uniswap liquidity.** "Show my LP positions" lists your v3 and v4 positions with their price range, whether the price is inside it, the amounts, uncollected fees and value.
  - The Portfolio page draws each range against the current price, and the total counts the positions.
  - v3 positions are found onchain. The v4 position manager cannot list an owner's positions, so the app lists the v4 positions it minted and the IDs you save.
- **Manage your liquidity by asking.** "Provide 0.5 ETH and USDC liquidity, 5% either side of the price" opens a position. The agent can also add to a position, remove part or all of it, or collect its fees. This works on v3 pools and on v4 pools without hooks.
  - "Move my ETH/USDC position to 3,000–3,400" rebalances it as one action you approve once: the position is emptied, its funds are swapped toward the ratio the new range needs, and the new range is opened in the same pool. The swap's output is checked on its own simulated step, so withdrawn funds cannot leave the account through it.
  - The app builds the calls itself. It sizes the deposit, approves only what it needs, and sets minimums from your slippage limit.
  - Before a deposit it quotes the pair both ways for the deposit's value, and refuses when the pool's price is further from the market than the pool's fee plus your slippage limit. A stale or pushed pool would otherwise sell your deposit at the wrong price. "Is the 0.05% ETH/USDC pool on price for 1 ETH?" runs the same check without preparing anything.
  - Every action pays only your account. Anyone may add to a v3 position, so the app checks that you own the position before preparing and again before signing.
  - Liquidity counts nothing toward the spending caps, since it stays yours. Autopilot deposits up to $1,000 a day by default; past that, deposits wait for you. Settings lets you change that limit and remove the position managers from the allowed contracts.
- **Choose how much the agent may do.**
  - **Ask every time:** nothing is signed without your click and, if the wallet is locked, your password.
  - **Autopilot:** swaps and sends within your per-transaction and daily USD caps, and liquidity actions within your daily deposit limit and the rest of your policy, are signed without asking, while the wallet is unlocked. Autopilot sends only to addresses saved in your address book.
  - An agent can pause Autopilot, but it cannot resume it or change your limits.
  - When an action uses a chain, contract, token or recipient your policy doesn't list, its card names what is missing. **Approve once** leaves your policy as it is. **Always allow** asks for your password, adds the missing entries to your policy, and approves the action. A step that does not match what its action claims is still refused outright.
- **Pick your inference.** The app has no agent loop of its own. Each conversation runs through an unmodified agent CLI, restricted to this app's tools:

| You bring | Harness that serves it | How the app reaches the model |
|---|---|---|
| Claude subscription (Pro, Max, Team) | [Claude Code](https://github.com/anthropics/claude-code) 2.1.336+ | Claude Code's own sign-in; the app never sees the credentials |
| Anthropic API key | Claude Code 2.1.336+ | Through the app's loopback relay, which adds the key |
| ChatGPT subscription | [Codex CLI](https://github.com/openai/codex) 0.173.0+ | Codex's own sign-in, started from **Sign in to Codex** in the app; subagents are checked at runtime to inherit the restrictions |
| Any OpenAI-compatible endpoint, including a local model | [OMP](https://github.com/can1357/oh-my-pi) 19.4.1+ | Through the app's loopback relay, which adds the key if there is one |

## Architecture

```mermaid
flowchart LR
  subgraph Owner["You"]
    UI[Web UI]
    CLI[epu-chain CLI]
  end
  subgraph Daemon["Daemon (loopback only, holds every secret)"]
    API[Owner API]
    MCP[MCP tools]
    RELAY[Model relay]
    VAULT[(Encrypted vault)]
    SIGNER[Signer + sign gate]
    POLICY[Policy engine]
    DB[(SQLite: actions,<br/>activity, chats)]
  end
  subgraph Harness["Agent CLI (untrusted)"]
    H[Claude Code / Codex / OMP]
    SHIM[MCP stdio shim]
  end
  UI & CLI --> API
  H --> SHIM --> MCP
  H -- API key or local model --> RELAY --> LLM[(Model endpoint)]
  H -- subscription --> VENDOR[(Anthropic / OpenAI)]
  MCP -- if a key is set --> TAPI[(Uniswap Trading API)]
  MCP --> RPC[(Chain RPC)]
  MCP --> DB
  API --> POLICY --> SIGNER --> RPC
  VAULT -.-> MCP & RELAY & SIGNER
```

- **Daemon** (`apps/daemon`, Bun). It serves the web UI, the owner API, the MCP tools at `/mcp` and the model relay at `/relay/*`, all on `127.0.0.1`. It holds the vault, the in-memory signer and the policy engine.
- **Web UI** (`apps/web`, React). Chat, approvals, portfolio, charts, activity and settings.
- **CLI** (`apps/cli`). Runs the daemon and handles owner actions from a terminal: `status`, `unlock`, `lock`, `pause`, `resume` and `login codex`.
- **Desktop app** (`apps/desktop`, Tauri 2, Linux). The web UI in its own window. It starts the daemon, or uses one you already run, and stops the daemon it started when you close it.
- **MCP shim** (`apps/shim`). Each Harness starts it as a stdio MCP server. It forwards tool calls to the daemon with a token for that session only.
- **Packages.**
  - `packages/uniswap`: the Trading API client, the direct route, the calldata decoder and the onchain pool reads.
  - `packages/policy`: the pure policy engine.
  - `packages/chain`: the keystore, vault and chain profiles.
  - `packages/shared`: shared schemas.
- **Chains** are JSON profiles in `chains/`. Ethereum mainnet and a local mainnet fork ship today. Adding a chain is a new profile, with no code change.

The full design, with sequence diagrams and the correctness properties the tests check, is in [docs/design.md](docs/design.md).

## Security model

The agent is treated as untrusted. Everything below is enforced by the daemon, not by instructions to the model.

- **The agent cannot sign.**
  - No MCP tool approves or signs.
  - Session and relay tokens are refused on every owner route.
  - Signing happens only through the approve route (owner token) or the Autopilot runner.
- **Every signature passes the sign gate.** Before each signing, [`execute`](apps/daemon/src/actions/execute.ts) reloads the action from the store, re-decodes its steps and re-simulates them. It then re-checks the policy. It signs only if all of these hold:
  - the approver is allowed;
  - the wallet is unlocked;
  - the action has not expired;
  - the simulation succeeded;
  - there are no safety violations;
  - the keystore and chain sit on the same side of the fork line;
  - the signing key is the account the action was prepared for.
- **Only known calls are signed without the owner.**
  - The decoder accepts the pinned Universal Router's `execute`, `Permit2.approve`, ERC-20 `approve` and `transfer`, WETH `deposit` and `withdraw`, and plain ETH payments.
  - Each must be canonically ABI-encoded. Anything else is refused.
  - A call to any other function is decoded from the signature stored with it. It always needs the owner's approval, and it is refused if the simulation shows it granting any approval.
  - Swaps are signed as plain transactions, never as typed-data signatures.
- **Funds leave only by a send, or by a call the owner approves.** A swap, wrap or unwrap must pay only the account. A send must move exactly its amount to its recipient, and Autopilot sends only to the address book. Saving an address asks for the password.
- **Secrets stay in the daemon.**
  - RPC URLs and API keys live in a vault encrypted with your wallet password. The private key is a Foundry keystore, decrypted into memory only while unlocked.
  - Harnesses get a scrubbed environment and a fresh working folder. Before launch, the arguments and environment are scanned for any vault value.
  - API-key traffic goes through the relay. The relay adds the key and redacts it from upstream errors.
  - A canary test runs every route and tool with marked secrets, then scans logs, activity, files and Harness output for them.
- **Harnesses are locked down.**
  - Each Harness starts without its own shell, web or browser tools, and cannot write files.
  - The user's personal instruction files, memory and skills are not loaded.
  - Lockdown tests run each installed CLI against a capture stub and assert the exact tool list.
- **Mainnet and forks never mix.** A mainnet fork keeps chain ID 1, so keystores are marked fork-only or not. A fork-only key never signs for a real chain, and a real key never signs on a fork.
- **Local surface.**
  - The daemon binds `127.0.0.1`. It accepts only exact loopback `Host` headers, which blocks DNS rebinding, and only its own UI's `Origin`.
  - Owner tokens are kept in memory as hashes and expire after 12 idle hours.
  - Anything that loosens the policy or resumes Autopilot needs the password.

## Setup

You need:

- Linux or macOS
- [Bun](https://bun.sh) 1.4.4 or later
- [Foundry](https://getfoundry.sh) (`anvil`, for the fork demo and fork tests)
- At least one Harness from the table above
- A Uniswap Trading API key (optional). With one, mainnet swaps route across Uniswap v2, v3 and v4. Without one, and always on a local fork, they route through Uniswap v3 pools only, quoted onchain.
- An Ethereum mainnet RPC URL

```sh
git clone https://github.com/hooftly/epu-chain-agent.git
cd epu-chain-agent
bun install --frozen-lockfile
bun run build            # builds the web UI the daemon serves
bun run epu-chain daemon # http://127.0.0.1:4870
```

Open `http://127.0.0.1:4870`. On first run, create or import a wallet with a password, then pick an approval mode. To keep the app's keystores away from your real Foundry ones, set `EPU_CHAIN_KEYSTORE_DIR` before starting the daemon. The default is `~/.foundry/keystores`.

### Desktop app (Linux)

The desktop app shows the same UI in its own window.

- It looks for the daemon on port 4870, or on `EPU_CHAIN_PORT` if set.
- If no daemon is running, it starts one. Closing the window stops it.
- A daemon you started from a terminal is used as is, and left running.
- Links to other sites open in your browser.

To build it you need Rust 1.85 or later, `unzip` and the WebKitGTK 4.1 development package (`libwebkit2gtk-4.1-dev` on Debian and Ubuntu). Then run:

```sh
bun install --frozen-lockfile
bun run desktop:build    # or desktop:dev, to run it from source
```

The `.deb` and the AppImage are written to `apps/desktop/src-tauri/target/release/bundle/`.

- They include the daemon, the UI and the chain profiles.
- They include Bun 1.4.4, which runs the daemon, so the app needs no Bun of its own on your computer. The build downloads Bun's official release and checks it against the checksum Bun publishes. Bun's license ships in the app as `app/licenses/bun.md`.
- They do not include Foundry or any Harness. Install those as above. The app finds them on your login shell's `PATH`, as a terminal would.
- The daemon's log is `~/.local/state/epu-chain-agent/desktop-daemon.log`. If the daemon fails to start, the window shows that path.

### Connect a Harness

Each connection is added in **Settings → Connections**. The status line there reports whether the CLI is installed, recent enough and signed in.

- **Claude subscription.** Install Claude Code and run `claude` once to sign in. The app uses that sign-in as is.
- **Anthropic API key.** Add the key in Settings → Connections. It goes into the vault, and Claude Code reaches Anthropic through the relay.
- **ChatGPT subscription.** Install Codex CLI, then click **Sign in to Codex** in New conversation or in Settings → Connections. The app runs Codex's own sign-in and shows the link it prints: finish in your browser, or pick **Use a one-time code instead** to sign in from another device. From a terminal, `bun run epu-chain login codex` does the same (add `--device-auth` on a headless machine). Either way, Codex signs in to the app's own Codex home, separate from your personal one, so your own Codex settings and instructions never reach the agent. Before offering the connection, the app checks once per Codex version that subagents inherit the restrictions. If the check fails, the connection is disabled. Each model you can pick is checked the same way, and one that fails is not offered.
- **OpenAI-compatible or local model.** Install OMP.

  For a local model, start it with Ollama, LM Studio, llama.cpp, vLLM, Jan, KoboldCpp or any other OpenAI-compatible server on this computer. Then open **New conversation**. The app looks for model servers at their usual ports on 127.0.0.1 and lists each one it finds with an **Add** button. For a server on another port, type its address, such as `127.0.0.1:18080`, in the box below the list. It was tested with Inkling 2 Mini.

  For a hosted endpoint, add its base URL, a label and an optional key in Settings → Connections.

A subscription conversation runs the CLI's default model unless you pick another in **New conversation**: `fable`, `opus`, `sonnet` or `haiku` for Claude Code, and the models Codex lists for your account.

## Demo on a mainnet fork

1. Start the daemon (above) and leave it running.
2. In a second terminal, run:
   ```sh
   EPU_FORK_RPC_URL=<your mainnet RPC URL> bun run demo-fork
   ```
   This starts Anvil on a fork of mainnet and makes a fork-only keystore active. If the app is new, it creates one. Otherwise it asks before switching. It also offers to store your Trading API key (optional; mainnet swaps use it, while the fork always uses the direct route), funds the account with 10 ETH (`--eth N`), and switches the app to `mainnet-fork`. The RPC URL stays out of Anvil's command line and out of the output.
3. In the UI, start a chat and try:
   - "What's in my wallet?"
   - "Chart ETH against USDC for the last day"
   - "Swap 0.5 ETH for USDC"

   Then approve the card, and watch it confirm in Activity.
4. In the wallet panel, unlock the wallet and switch **Approvals** to **Autopilot** (it asks for the password). Then ask for a small swap. It signs without asking while within your caps. Ask for one over the cap and it waits for you. Click **Pause Autopilot** (or run `bun run epu-chain pause`) and Autopilot stops at once.

Ctrl-C in the demo terminal stops the fork.

## Uniswap integration

The line ranges below are for this commit.

**Trading API** ([`packages/uniswap/src/trading-api.ts`](packages/uniswap/src/trading-api.ts))

- [L139–L189](packages/uniswap/src/trading-api.ts#L139-L189): request handling.
  - Retries with backoff on 429.
  - Parses error bodies.
  - Refuses an answer built for a Universal Router version other than the pinned one (`x-universal-router-version`).
- [L191–L206](packages/uniswap/src/trading-api.ts#L191-L206): `check_approval`, for the Permit2 approval and the allowance reset some tokens need.
- [L208–L236](packages/uniswap/src/trading-api.ts#L208-L236): `/quote`.
  - Limited to V2, V3 and V4 routes.
  - Requests `generatePermitAsTransaction: true` with `permitAmount: "EXACT"`, so the permit is an onchain `Permit2.approve` and nothing is signed as typed data.
  - Cached for 15 s.
- [L238–L245](packages/uniswap/src/trading-api.ts#L238-L245): `/swap`.
- [L248–L286](packages/uniswap/src/trading-api.ts#L248-L286): quote parsing.

**Direct route, without a key** ([`packages/uniswap/src/direct.ts`](packages/uniswap/src/direct.ts))

- [L137–L153](packages/uniswap/src/direct.ts#L137-L153): candidate paths. Every v3 pool for the pair with liquidity, and the two deepest pools of each leg through WETH.
- [L248–L371](packages/uniswap/src/direct.ts#L248-L371): `quoteDirect`. QuoterV2 quotes every path in one Multicall3 call at one block, and the best route that fills completely is kept ([L187–L201](packages/uniswap/src/direct.ts#L187-L201)). An RPC failure is reported as one ([L219–L231](packages/uniswap/src/direct.ts#L219-L231)), not as a route that cannot fill.
- [L382–L441](packages/uniswap/src/direct.ts#L382-L441): `directApprovals`. It reads both allowances and returns only the approvals the swap needs: a reset for USDT-like tokens, Permit2, and a Permit2 allowance for exactly the amount.
- [L443–L491](packages/uniswap/src/direct.ts#L443-L491): `buildDirectSwap`. One `execute` for ERC-20 or ETH in or out, exact in or out. The router wraps and unwraps, refunds unused ETH, and returns any WETH an exact-input swap leaves behind. v3 inputs carry Universal Router 2.1's per-hop price field, empty ([L61–L67](packages/uniswap/src/direct.ts#L61-L67)).

**Calldata decoder** ([`packages/uniswap/src/decode.ts`](packages/uniswap/src/decode.ts))

- [L42–L70](packages/uniswap/src/decode.ts#L42-L70): strict decoding. Calldata must be the canonical ABI encoding, optionally followed by the Trading API's 22-byte quote tag.
- [L72–L152](packages/uniswap/src/decode.ts#L72-L152): `decodeStep`, the allowlist of calls the app will sign. It covers the pinned router's `execute`, `Permit2.approve`, ERC-20 `approve` and `transfer`, WETH wrap and unwrap, and plain ETH payments.
- [L344–L376](packages/uniswap/src/decode.ts#L344-L376): `decodeContractCall`, for a contract call the owner approves. The calldata must be the canonical encoding of the signature stored with the action.

**Onchain reads** ([`packages/uniswap/src/onchain.ts`](packages/uniswap/src/onchain.ts))

- [L78–L124](packages/uniswap/src/onchain.ts#L78-L124): V3 pool discovery across fee tiers through the factory. [L126–L158](packages/uniswap/src/onchain.ts#L126-L158): the pool holding the most of both tokens, for a new position.
- [L192–L212](packages/uniswap/src/onchain.ts#L192-L212): spot price from `slot0`.
- [L226–L257](packages/uniswap/src/onchain.ts#L226-L257): USD price, taking the reference stablecoin as one dollar. It uses the deepest direct pool, or else a route through WETH. It is for display only: the portfolio, positions and charts use it, and the caps are valued by quote.
- [L265–L317](packages/uniswap/src/onchain.ts#L265-L317): price history for charts. It takes 48 `slot0` samples across the window, read at past blocks in one JSON-RPC batch.

**Liquidity positions** ([`packages/uniswap/src/liquidity.ts`](packages/uniswap/src/liquidity.ts), [`positions.ts`](packages/uniswap/src/positions.ts))

- [`liquidity.ts` L34–L61](packages/uniswap/src/liquidity.ts#L34-L61): `sqrtRatioAtTick` and `tickAtSqrtRatio`, exact integer ports of TickMath. [L94–L139](packages/uniswap/src/liquidity.ts#L94-L139): token amounts for liquidity and liquidity for amounts, as LiquidityAmounts. [L141–L145](packages/uniswap/src/liquidity.ts#L141-L145): uncollected fees from fee growth.
- [`positions.ts` L88–L132](packages/uniswap/src/positions.ts#L88-L132): `findV4Pools`, the v4 pools without hooks for a pair, read through StateView.
- [`positions.ts` L206–L330](packages/uniswap/src/positions.ts#L206-L330): `v3Positions`. It lists the position manager's IDs for the owner and reads each position's pool, its amounts at the pool's price, and its uncollected fees from a `collect` simulated as the owner.
- [`positions.ts` L341–L445](packages/uniswap/src/positions.ts#L341-L445): `v4Positions`, by ID through the PositionManager and StateView, with fees from the fee growth inside the range.
- [`apps/daemon/src/mcp/positions.ts` L164–L213](apps/daemon/src/mcp/positions.ts#L164-L213): the view that `get_positions`, the portfolio total and the Portfolio page share, valued at spot like holdings.

**Liquidity actions** ([`packages/uniswap/src/lp.ts`](packages/uniswap/src/lp.ts), [`apps/daemon/src/actions/liquidity.ts`](apps/daemon/src/actions/liquidity.ts))

- [`lp.ts` L36–L107](packages/uniswap/src/lp.ts#L36-L107) and [L158–L289](packages/uniswap/src/lp.ts#L158-L289): calls to the v3 position manager and the v4 PositionManager. Each pays only the account; on v4, unused ETH is swept back to it.
- [`decode.ts` L156–L342](packages/uniswap/src/decode.ts#L156-L342): the decoder accepts only those shapes, with empty hook data. Anything else is an unknown call.
- [`packages/policy/src/evaluate.ts` L363–L448](packages/policy/src/evaluate.ts#L363-L448): the Policy for liquidity. It checks the manager, approvals to the expected spender only and for no more than the deposit, recipients and the position's owner, allowed tokens, and outflows up to the maximums. The Autopilot deposit limit is checked with the caps. [L450–L577](packages/policy/src/evaluate.ts#L450-L577): a rebalance. The removal comes first and the new position last, with at most one swap between through the pinned router. The swap is measured on its own simulated step: it must pay the account at least its minimum and take no more than its input.
- [`liquidity.ts` L185–L230](apps/daemon/src/actions/liquidity.ts#L185-L230): the range in ticks. [L248–L337](apps/daemon/src/actions/liquidity.ts#L248-L337): the market check, quoting the pair both ways for the deposit's value. [L452–L555](apps/daemon/src/actions/liquidity.ts#L452-L555): sizing the deposit, with maximums and minimums from the slippage limit. [L751–L853](apps/daemon/src/actions/liquidity.ts#L751-L853): `check_pool`. [L855–L892](apps/daemon/src/actions/liquidity.ts#L855-L892): the positions an action may change. [L1109–L1302](apps/daemon/src/actions/liquidity.ts#L1109-L1302): `prepareRebalance`. It empties the position, swaps toward the new range's ratio through the direct route, and sizes the new position at the price the quoter says the swap leaves the pool, where the market check also runs.
- [`apps/daemon/src/actions/execute.ts` L18–L38](apps/daemon/src/actions/execute.ts#L18-L38): the ID of a minted v4 position, read from the receipt and saved.
- [`packages/uniswap/src/activity.ts` L145–L219](packages/uniswap/src/activity.ts#L145-L219): a pool's swaps over the last day, from the v3 pool's `Swap` events or the v4 PoolManager's for the pool's ID, with the fees traders paid and the part liquidity providers kept. [`apps/daemon/src/actions/activity.ts` L83–L139](apps/daemon/src/actions/activity.ts#L83-L139): their USD values for `find_pools` and `check_pool`, and a deposit's estimated fees a day.

**Pinned contracts:** [`chains/mainnet.json` L12–L26](chains/mainnet.json#L12-L26). These are the Universal Router 2.1.2, Permit2, and the V3 and V4 factory, quoter, state-view and position-manager addresses.

**Swap pipeline** (`apps/daemon/src/actions`)

- [`prepare.ts` L412–L458](apps/daemon/src/actions/prepare.ts#L412-L458): resolves tokens and gets the quote, from the Trading API when a key is set and from the direct route otherwise. A direct quote that moves the price more than 5% along its route, against a probe at a thousandth of the size, is refused ([L360–L374](apps/daemon/src/actions/prepare.ts#L360-L374); the probe is in [`direct.ts` L169–L185](packages/uniswap/src/direct.ts#L169-L185)).
- [`prepare.ts` L460–L559](apps/daemon/src/actions/prepare.ts#L460-L559): builds the steps in order: allowance reset, approval, permit, swap ([L474–L501](apps/daemon/src/actions/prepare.ts#L474-L501) picks the Trading API's or the direct route's). Then it checks that the swap targets the pinned router and decodes each step. `finishAction` ([L317–L344](apps/daemon/src/actions/prepare.ts#L317-L344)) checks that every step comes from this account, simulates the bundle and evaluates the policy. Both routes, and every other kind of action, go through the same checks.
- [`prepare.ts` L144–L272](apps/daemon/src/actions/prepare.ts#L144-L272): the policy inputs. These are the simulated outflow, valued by quoting it into the reference stablecoin, the last 24 hours' spending, a deposit's value quoted into the reference stablecoin and the last 24 hours' deposits, the decoded steps and the action's intent.
- [`simulate.ts` L69–L230](apps/daemon/src/actions/simulate.ts#L69-L230): simulates every step together with `eth_simulateV1` and reads the balance changes, in all and step by step, from Transfer, Deposit and Withdrawal logs, ERC-721 and ERC-1155 transfers, and any approval the steps grant.
- [`execute.ts` L59–L202](apps/daemon/src/actions/execute.ts#L59-L202): re-decodes ([L40–L57](apps/daemon/src/actions/execute.ts#L40-L57)), re-simulates and re-checks, runs the sign gate ([`gate.ts` L27–L50](apps/daemon/src/actions/gate.ts#L27-L50)), then signs and sends each step and waits for receipts.

**Agent tools** ([`apps/daemon/src/mcp/tools.ts`](apps/daemon/src/mcp/tools.ts))

- [`find_pools` L137–L218](apps/daemon/src/mcp/tools.ts#L137-L218)
- [`get_quote` L220–L235](apps/daemon/src/mcp/tools.ts#L220-L235)
- [`get_price_history` L237–L265](apps/daemon/src/mcp/tools.ts#L237-L265)
- [`prepare_swap` L360–L384](apps/daemon/src/mcp/tools.ts#L360-L384)
- [`get_positions`, `check_pool` and the liquidity prepare tools](apps/daemon/src/mcp/lp-tools.ts)
- The wallet tools: [`apps/daemon/src/mcp/wallet-tools.ts`](apps/daemon/src/mcp/wallet-tools.ts), built by [`apps/daemon/src/actions/wallet.ts`](apps/daemon/src/actions/wallet.ts)

## Tests

```sh
bun run check && bun run typecheck && bun run test
```

Tests that need the network or local tools are skipped unless their inputs are set:

- `ETH_MAINNET` (a mainnet RPC URL) and `anvil` turn on the fork tests: swaps through the direct route, the wallet tools, liquidity positions, the demo script, and the canary test on a fork.
- `UNISWAP_API_KEY` turns on the live Trading API tests (quotes only). The fork tests do not need it: a fork always swaps through the direct route.
- The Harness lockdown tests run for each installed CLI. `EPU_INKLING_URL` adds a real local model run through OMP.

The desktop shell has its own Rust tests. They need the build tools above and the asset bundle:

```sh
bun run desktop:bundle
cd apps/desktop/src-tauri && cargo test
```

[docs/testing.md](docs/testing.md) lists what the automated tests cover. It also has the manual checklists for each Harness and for the desktop app.

## Documentation

- [Requirements](docs/requirements.md)
- [Design](docs/design.md)
- [Implementation plan](docs/tasks.md)
- [Testing](docs/testing.md)
- [AI attribution](docs/ai-attribution.md)
- [Uniswap developer feedback](FEEDBACK.md)
- [llms.txt](llms.txt): a short guide to the project and its key files, for AI agents

## License

[MIT](LICENSE). The desktop packages also ship Bun, under its own license, included in them as `licenses/bun.md`.
