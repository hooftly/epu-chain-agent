# Requirements Document

## Introduction

The App is a local, chat-driven interface for Uniswap and portfolio management on EVM chains. A user describes what they want in plain language. An agent answers by calling deterministic tools for balances, prices, quotes, simulations and charts. When the user wants a trade, the agent prepares it, and the App signs it only under the user's approval rules.

The App does not include an agent of its own. Every conversation runs through an existing agent CLI (a Harness), which the App starts and connects to its tools. This lets the user bring the inference they already have:

- a Claude or ChatGPT subscription, signed into that vendor's own CLI;
- an Anthropic API key;
- any OpenAI-compatible endpoint, including a local model such as Inkling 2 Mini on a consumer GPU.

Whichever is used, no agent sees a private key, an RPC URL or a provider API key, and no agent can sign. Ethereum mainnet is the first chain, and adding another EVM chain takes configuration only.

The project is an ETHGlobal Agentic Markets entry on the From Scratch path.

## Glossary

- **App**: the whole product: Daemon, UI and CLI.
- **Daemon**: the local background process that holds Secrets, serves Tools, relays model traffic for API-key sources, simulates and signs.
- **UI**: the App's interface, served on the loopback address or shown in a desktop window.
- **CLI**: the App's command-line companion for owner actions such as unlocking.
- **Desktop App**: the App's Linux desktop application. It is a native window around the UI that starts and stops the Daemon.
- **Owner Channel**: the UI and CLI functions reserved for the wallet's owner: unlocking, approving, and changing Policy. Agents cannot reach it.
- **Harness**: an unmodified agent CLI that the App starts for a conversation. The supported Harnesses are Claude Code, Codex CLI and OMP. Other agent CLIs, such as Antigravity CLI, are deferred until after the hackathon.
- **Inference Source**: where a Harness gets its model. It is one of:
  - a **Subscription**: the user's own plan, signed into that vendor's CLI;
  - an **Anthropic Source**: an Anthropic API key, or Claude on a cloud provider that Claude Code supports;
  - an **OpenAI-Compatible Source**: a hosted or local endpoint that serves the OpenAI chat completions format.
- **Model Connection**: an Inference Source paired with the Harness that runs it.
- **Model Relay**: the Daemon's loopback endpoint. A Harness using an API-key Inference Source sends its model requests here, and the Daemon forwards them upstream with the provider credential attached.
- **Relay Token**: the credential one Harness session uses with the Model Relay.
- **Tool**: a deterministic function an agent may call. It is either a **Read Tool** or a **Prepare Tool**.
- **Pending Action**: an unsigned transaction built by a Prepare Tool and stored in the Daemon. The Daemon keeps it together with its decoded call, simulation result and plain-language summary.
- **Approval Mode**: either *Ask Every Time* or *Autopilot*.
- **Policy**: the user's limits for signing:
  - allowed chains, tokens and contracts;
  - per-transaction and daily value caps;
  - maximum slippage;
  - the Address Book.
- **Address Book**: the owner's saved recipients, each an address with a label. Autopilot sends funds only to them.
- **Loosening Change**: any change that lets agents do more: unlocking, resuming, enabling Autopilot, raising a cap, or allowing a new token, contract or recipient.
- **Tightening Change**: any change that lets agents do less: locking, pausing, lowering a cap, or removing an allowance.
- **Keystore**: an encrypted key file in Foundry's format (Web3 Secret Storage v3) that `cast` can use.
- **Secret**: an RPC URL, a provider API key, a Uniswap API key, a Keystore password, or a decrypted private key.
- **Session Token**: the credential issued to one agent session for the App's tool server. It grants Read and Prepare Tools only.
- **Chain Profile**: the configuration for one EVM chain:
  - chain ID;
  - RPC reference;
  - explorer;
  - Uniswap deployment addresses;
  - reference stablecoin;
  - token list.

## Requirements

### Requirement 1: Local app and owner access

**User Story:** As a user, I want the App to run entirely on my machine, so that my wallet and data are not exposed to the network.

*Priority: Must*

#### Acceptance Criteria

1. THE Daemon SHALL listen only on the loopback interface by default.
2. THE Daemon SHALL require an owner credential on every Owner Channel request.
3. THE Daemon SHALL refuse Owner Channel requests made with a Session Token or a Relay Token.
4. WHEN the App starts, THE UI SHALL show the lock state, the active Chain Profile, the active account and the Approval Mode.

### Requirement 2: Chain profiles

**User Story:** As a user, I want Ethereum mainnet out of the box and any EVM chain by configuration, so that the App isn't tied to one network.

*Priority: Must (mainnet), Should (a second chain shown working)*

#### Acceptance Criteria

1. THE App SHALL ship with an Ethereum mainnet Chain Profile.
2. THE App SHALL let the user add a Chain Profile through configuration only, with no code change.
3. WHEN a Chain Profile is activated, THE Daemon SHALL compare the RPC endpoint's `eth_chainId` with the profile's chain ID. IF they differ, THEN THE Daemon SHALL refuse to use the profile.
4. THE App SHALL accept a local fork, such as Anvil, as the RPC endpoint for a Chain Profile.
5. IF a Chain Profile lacks a Uniswap deployment address that a Tool needs, THEN THE Tool SHALL report the feature as unavailable on that chain.

### Requirement 3: Secret handling

**User Story:** As a user, I want my RPC URLs, API keys and private keys kept away from every agent, so that neither a confused agent nor a manipulated one can leak or misuse them.

*Priority: Must*

#### Acceptance Criteria

1. THE Daemon SHALL store Secrets encrypted at rest.
2. THE Daemon SHALL NOT include any Secret in model context, Tool results, logs, the Activity Log or error messages.
3. WHEN the Daemon starts a Harness, THE Daemon SHALL give it an environment, arguments and working directory that contain no Secrets.
4. THE UI SHALL mask a Secret once it has been entered and SHALL NOT display it again.
5. THE App SHALL NOT accept a Secret through chat input.

### Requirement 4: Wallet keystore

**User Story:** As a user, I want to use an existing Foundry keystore or create one in the App, so that my key stays encrypted and portable.

*Priority: Must*

#### Acceptance Criteria

1. THE App SHALL list and import Keystores from the Foundry keystore directory.
2. THE App SHALL create a new Keystore, and SHALL import a raw private key into a new Keystore, through the UI only.
3. THE App SHALL refuse to create or import a Keystore with an empty password.
4. `cast` SHALL be able to use a Keystore created by the App, with the same password.
5. THE App SHALL show only a Keystore's account address and name, never its key material.

### Requirement 5: Lock and unlock

**User Story:** As a user, I want to unlock the wallet from the UI or a terminal, so that I can let the agent act within my rules and lock it again at any time.

*Priority: Must*

#### Acceptance Criteria

1. THE App SHALL accept the Keystore password only through the UI's password dialog or the CLI's interactive terminal prompt.
2. THE CLI SHALL NOT read the password from command arguments, environment variables or files.
3. WHILE unlocked, THE Daemon SHALL hold the decrypted key in memory only.
4. THE App SHALL let the user lock from the UI or the CLI at any time, without a password.
5. WHERE an auto-lock timeout is set, THE Daemon SHALL lock when it expires.
6. WHEN the Daemon locks or stops, THE Daemon SHALL discard the decrypted key.

### Requirement 6: Model connections

**User Story:** As a user, I want to use the inference I already have, whether a subscription, an API key or my own model server, so that I don't need a new account to use the App.

*Priority: Must (Claude Code, Codex CLI and OMP). Antigravity CLI is deferred: the design keeps room for it, but the hackathon build does not include it.*

#### Acceptance Criteria

1. THE App SHALL run every conversation through a Harness, and SHALL NOT contain its own agent loop.
2. WHEN the Inference Source is a Claude Subscription or an Anthropic Source, THE App SHALL use Claude Code.
3. WHEN the Inference Source is an OpenAI-Compatible Source, THE App SHALL use OMP.
4. WHEN the Inference Source is a ChatGPT Subscription, THE App SHALL use Codex CLI.
5. An Anthropic Source SHALL accept only Anthropic's API or a cloud provider that Claude Code supports. THE App SHALL NOT route a non-Claude model to Claude Code.
6. THE App SHALL be tested with Inkling 2 Mini served locally over an OpenAI-compatible endpoint.
7. THE App SHALL let the user choose the Model Connection for each conversation.
8. IF a Model Connection is unavailable, THEN THE UI SHALL state the reason: Harness not installed, Harness version below the tested minimum, not signed in, endpoint unreachable, or key rejected.
9. THE App SHALL look for OpenAI-compatible model servers at their usual ports on 127.0.0.1 and offer each one that lists models as a connection to add in one step. While looking, it SHALL contact no other address and save nothing. IF none answers, THEN THE UI SHALL name the servers and ports it checked and accept another address. THE UI SHALL offer this wherever a conversation is started, and SHALL say when OMP is missing or too old.
10. WHEN the user starts a conversation on a Claude or ChatGPT Subscription, THE UI SHALL offer the models its CLI can run, and the CLI's own default. THE App SHALL start the CLI with the chosen model on every turn, and SHALL accept only a model name that cannot be read as a CLI option.

### Requirement 7: Harness terms compliance

**User Story:** As a user signing in with my own subscription, I want the App to use each Harness only in ways its maker permits, so that my account is not put at risk.

*Priority: Must*

#### Acceptance Criteria

1. THE App SHALL run the Harness binary the user installed, unmodified, using only its documented interfaces and options.
2. Sign-in for a Subscription SHALL complete through the vendor's own CLI flow. THE App SHALL NOT read, store, copy or forward Subscription credentials or session tokens.
3. Traffic for a Subscription SHALL go directly from the Harness to its vendor and SHALL NOT pass through the Model Relay.
4. THE App SHALL NOT use one Harness to sign into another vendor's Subscription. THE App SHALL run OMP with an App-owned profile that is separate from the user's own OMP configuration and holds no subscription sign-ins.
5. THE App SHALL make no model calls of its own. Conversation titles SHALL come from the first user message, and chart captions SHALL come from templates. WHERE a Harness offers options to turn off its own side calls, such as title generation, THE App SHALL turn them off.
6. THE App SHALL start each Harness in a dedicated working directory that holds only the App's tool configuration, agent instructions and that Harness's own session data.
7. THE App's name, logo and UI SHALL NOT present it as made or endorsed by any Harness vendor. Plain statements such as "runs Claude Code" are allowed.
8. WHERE a Subscription's CLI can be signed in for the App without a terminal, THE UI SHALL offer a button that runs the CLI's own login command and shows only what the user needs to finish it: the link the CLI prints on the vendor's sign-in host and, for a code flow, the one-time code. THE Daemon SHALL stop that sign-in when the user cancels it, after 15 minutes, or when the Daemon stops.

### Requirement 8: Model relay

**User Story:** As a user with an API key, I want my key to stay with the App while an agent uses it, so that the agent process never holds my provider credential.

*Priority: Must*

#### Acceptance Criteria

1. WHEN a Harness uses an Anthropic Source or an OpenAI-Compatible Source that needs a credential, THE App SHALL configure the Harness to reach the model only through the Model Relay, using a Relay Token.
2. THE Model Relay SHALL listen only on the loopback interface.
3. THE Model Relay SHALL reject any request without a valid Relay Token. THE Daemon SHALL issue one Relay Token per session and SHALL revoke it when the session ends.
4. THE Model Relay SHALL forward a request only to the upstream configured for that session's Inference Source, and SHALL attach the provider credential itself.
5. THE Model Relay SHALL support the Anthropic Messages format and the OpenAI chat completions format, including streamed responses.
6. THE Model Relay SHALL NOT log request bodies, response bodies or credentials.

### Requirement 9: Conversation

**User Story:** As a user, I want to ask questions and request trades in plain language and see exactly what the agent did, so that I can trust its answers.

*Priority: Must*

#### Acceptance Criteria

1. THE UI SHALL stream agent replies as they arrive.
2. THE UI SHALL show every Tool call with its name, inputs, status and result.
3. THE UI SHALL render Tool results as structured cards or charts, built from the Daemon's own record of each call, so that results look the same with every Harness.
4. THE App SHALL keep conversation history locally, across restarts.
5. WHEN a Tool produces a figure such as a balance, price or quote, THE UI SHALL display the Tool's figure, not the model's restatement of it.
6. WHEN the owner sends a message, THE Daemon SHALL put ahead of it, for the Harness only, the status of the conversation's Pending Actions that changed since the owner's previous message and of those still awaiting approval. The note SHALL carry only action IDs, kinds and statuses. The conversation SHALL keep and show the owner's message as written.

### Requirement 10: Read Tools

**User Story:** As a user, I want accurate portfolio, price and quote data, so that the agent's advice is grounded in chain state.

*Priority: Must, except where noted*

#### Acceptance Criteria

1. THE Daemon SHALL provide a portfolio Tool. It SHALL return the active account's native and ERC-20 balances on a chain, with USD values and a total. It SHALL name the assets it counts.
2. Every valuation SHALL state its price source and block number.
3. THE Daemon SHALL provide a swap quote Tool that uses the Uniswap Trading API with the user's API key.
4. *(Should)* WHEN no Trading API key is configured, the Trading API does not support the chain, or the chain is a fork, THE swap quote Tool SHALL quote onchain through the Chain Profile's Uniswap v3 quoter. It SHALL consider every v3 pool for the pair and routes through the wrapped native token. Uniswap v4 pools are deferred.
5. THE Daemon SHALL provide token lookup by symbol or address, and pool lookup for a token pair.
6. THE Daemon SHALL provide price history for a token pair over a selectable window.
7. *(Should)* THE Daemon SHALL list the account's Uniswap v3 and v4 liquidity positions with their range, in-range status, amounts, fees and value, as Requirement 24 describes.
8. Read Tools SHALL NOT change chain state or Daemon state.

### Requirement 11: Prepare Tools

**User Story:** As a user, I want the agent to prepare trades for me, so that I only have to check and approve them.

*Priority: Must (swap), Should (wrap and unwrap ETH; swaps without a Trading API key, requested 2026-12-04), liquidity actions are in Requirement 24*

#### Acceptance Criteria

1. THE Daemon SHALL provide a prepare-swap Tool for exact-input and exact-output swaps through Uniswap, including any token approval the swap needs.
2. WHEN a Prepare Tool runs, THE Daemon SHALL:
   - build the unsigned transactions;
   - simulate them;
   - store a Pending Action;
   - return its identifier with a plain summary: amounts, minimum received, price impact, fees and balance changes.
3. A swap, wrap, unwrap or liquidity action SHALL pay its output only to the active account. Only a send or a contract call (Requirement 23) may move funds to another address.
4. A Pending Action SHALL expire after a set time, and SHALL NOT be signed after it expires.
5. Prepare Tools SHALL NOT sign or broadcast.
6. A Pending Action SHALL settle entirely onchain in the transactions it contains. Prepare Tools SHALL NOT create off-chain orders, such as signed intents that a third party fills later.
7. *(Should)* WHEN no Trading API key is configured, the Trading API does not support the chain, or the chain is a fork, THE prepare-swap Tool SHALL build the swap itself from the onchain quote (10.4). It SHALL use only the Universal Router commands and approvals the decoder already accepts, and the swap SHALL pass the same simulation and Policy checks as one from the Trading API.
8. IF an onchain quote moves the price by more than 5% along its route, measured against a quote of the same route at a thousandth of the amount, THEN THE Daemon SHALL refuse to quote or prepare it, because the pools are too thin for the amount.
9. Every quote and Pending Action SHALL say whether its route came from the Trading API or from the Daemon's own onchain quote.

### Requirement 12: Approval and signing

**User Story:** As a user, I want nothing signed unless I approved it or it fits my Autopilot limits, so that an agent can't move my funds beyond what I allowed.

*Priority: Must*

#### Acceptance Criteria

1. No agent session SHALL have a Tool, Session Token or Relay Token that can sign, approve or broadcast.
2. In Ask Every Time mode, THE UI SHALL show each Pending Action's decoded call, simulation result and Policy check, and SHALL sign only after the user approves it.
3. In Autopilot mode, THE Daemon SHALL sign a Pending Action without asking only if it passes every Policy check. Otherwise, THE Daemon SHALL ask the user.
4. Before signing, THE Daemon SHALL decode the stored transaction itself, simulate it again against current state, and re-check the Policy. IF any check fails, THEN THE Daemon SHALL refuse to sign.
5. THE Daemon SHALL refuse to sign while locked.
6. After broadcast, THE Daemon SHALL track the transaction to a final status and record that status.
7. WHEN a Pending Action needs only what the Policy's lists leave out (its chain, a contract, a token or a recipient), THE UI SHALL let the owner approve it once, or approve it and add what it needs to the Policy. Adding is a Loosening Change (Req 13.2), and THE Activity Log SHALL record it with the action.
8. A step that does not match the action it belongs to SHALL block approval. Nobody SHALL be able to approve it.

### Requirement 13: Policy

**User Story:** As a user, I want limits that agents can tighten but never loosen, so that Autopilot stays inside the bounds I set.

*Priority: Must*

#### Acceptance Criteria

1. THE Policy SHALL include allowed chains, allowed tokens, allowed contracts, a per-transaction value cap, a daily value cap, a maximum slippage, an Approval Mode and the Address Book.
2. A Loosening Change SHALL require the Keystore password at the time of the change.
3. A Tightening Change SHALL require no password, and SHALL be available from the UI and the CLI.
4. THE Daemon SHALL give agents a pause Tool that stops Autopilot until the owner resumes it.
5. THE Activity Log SHALL record every Policy change with its time and source.

### Requirement 14: Tool server

**User Story:** As a user, I want every agent to get the same tools and the same protections, so that my choice of inference changes nothing about safety.

*Priority: Must*

#### Acceptance Criteria

1. THE Daemon SHALL expose the Tools to Harnesses over the Model Context Protocol.
2. THE Daemon SHALL issue each agent session its own Session Token, valid only for Read and Prepare Tools, and SHALL revoke it when the session ends.
3. Every Harness SHALL reach the Tools only through this server, under the same Policy. THE App SHALL have no other path from an agent to the Tools.
4. A Session Token copied out of a Harness's configuration SHALL give no more access than that session already had.
5. WHERE a Harness offers documented options to limit its built-in tools, THE App SHALL start it with only the App's Tools enabled.

### Requirement 15: Visualizations

**User Story:** As a user, I want charts of my portfolio and the markets, so that I can understand positions and trades at a glance.

*Priority: Must (allocation, price history, quote breakdown), Should (position ranges)*

#### Acceptance Criteria

1. THE UI SHALL render portfolio allocation, price history and swap quote breakdown charts from Tool data.
2. An agent SHALL choose a chart by calling a Tool, and THE UI SHALL draw it from data the Daemon returns. The model SHALL NOT supply the chart's data points.
3. *(Should)* THE UI SHALL render a liquidity position's price range against the current price.
4. Every chart SHALL label its data source and its time or block range.

### Requirement 16: Activity log

**User Story:** As a user, I want a record of everything an agent prepared and everything the App signed, so that I can audit what happened.

*Priority: Must*

#### Acceptance Criteria

1. THE Daemon SHALL record each Pending Action with its outcome: prepared, approved, rejected, expired, refused by Policy, signed, confirmed or failed.
2. Each signed entry SHALL include the transaction hash and an explorer link.
3. THE Daemon SHALL record unlock, lock, pause, resume and Policy changes.
4. THE UI SHALL show the Activity Log and let the user filter it by type.

### Requirement 17: CLI

**User Story:** As a user, I want to unlock, lock and check the App from a terminal, so that I can run it on a headless machine or after a reboot.

*Priority: Must*

#### Acceptance Criteria

1. THE CLI SHALL provide `unlock`, `lock`, `pause`, `resume` and `status` commands.
2. `status` SHALL report the lock state, Approval Mode, active account, active chain and pending approvals.
3. THE CLI SHALL use the Owner Channel, and SHALL treat `unlock` and `resume` as Loosening Changes.

### Requirement 18: Remote unlock

**User Story:** As a user away from my machine, I want to unlock, approve and pause from my phone, so that the agent can keep working while I'm out.

*Priority: Stretch*

#### Acceptance Criteria

1. THE App SHALL pair a remote device to the Owner Channel before accepting any request from it.
2. Remote requests SHALL travel only over an encrypted connection.
3. THE App SHALL let the user revoke a paired device.

### Requirement 19: Demo fork mode

**User Story:** As a builder or judge, I want to run the full flow on a mainnet fork, so that real Uniswap state can be shown without real funds.

*Priority: Should*

#### Acceptance Criteria

1. THE App SHALL provide a documented way to start against a local fork of Ethereum mainnet with a throwaway Keystore.
2. THE UI SHALL clearly mark a fork-backed Chain Profile as a fork.

### Requirement 20: Hackathon deliverables

**User Story:** As the team, we want the submission to meet ETHGlobal's and Uniswap's rules, so that the entry is eligible.

*Priority: Must*

#### Acceptance Criteria

1. THE repository SHALL be public and SHALL carry an open-source license, chosen before submission.
2. THE README SHALL cover:
   - setup;
   - architecture;
   - which Harness serves each Inference Source;
   - the exact files and lines where Uniswap is integrated.
3. THE repository SHALL contain `FEEDBACK.md`, and the team SHALL submit Uniswap's developer feedback form with a link to it.
4. THE repository SHALL contain the specification and planning files, and an AI attribution section stating where and how AI tools were used.
5. History SHALL consist of small, focused commits made after the event started.
6. THE demo video SHALL be 2 to 4 minutes long, at least 720p, with a human voiceover.

### Requirement 21: Desktop app

**User Story:** As a user, I want to open the App as a desktop application, so that I don't have to start the Daemon in a terminal and keep a browser tab open.

*Priority: Should (requested 2026-12-04)*

#### Acceptance Criteria

1. THE Desktop App SHALL show the UI in its own window, loaded only from the Daemon's loopback address.
2. WHEN the Desktop App starts and no Daemon is running, THE Desktop App SHALL start one, and SHALL stop it when the Desktop App quits.
3. WHEN a Daemon run by the same OS user is already listening, THE Desktop App SHALL use it and SHALL leave it running on quit.
4. IF the Daemon's port is held by another OS user's process, or by something that does not answer as the Daemon, THEN THE Desktop App SHALL refuse to load it and SHALL say why.
5. THE window SHALL navigate only within the UI. Other web links SHALL open in the system browser, and the page SHALL have no access to desktop APIs.
6. IF the bundled Bun is missing or cannot run, or the Daemon fails to start, THEN THE Desktop App SHALL show the reason and where the Daemon's log is.
7. THE Desktop App SHALL find the Harness CLIs on the user's login-shell `PATH`, as a terminal would.
8. A second launch SHALL bring the running window forward instead of starting another instance.
9. THE Desktop App SHALL be packaged for Linux as a `.deb` and an AppImage. The packages SHALL include the Bun the Daemon runs on: an official release, pinned by version and checksum, shipped with its license. Foundry and the Harness CLIs remain separate installs.

### Requirement 22: Portfolio page

**User Story:** As a user, I want to see every asset the App counts, so that a short summary never hides part of my portfolio.

*Priority: Should (requested 2026-12-04)*

#### Acceptance Criteria

1. THE UI SHALL provide a Portfolio page, reachable from the left column at any time, that lists every holding the portfolio read returns.
2. Each row SHALL show the token's symbol, its amount, its price, its value and its share of the total, largest value first. A holding without a price SHALL be listed last and marked as having no price.
3. THE Portfolio page SHALL show the total, the chain, whether the chain is a fork, the block the balances were read at and the price source.
4. THE Portfolio page SHALL name the assets the App counts on the chain and say that other tokens are not shown.
5. THE wallet panel SHALL list at most six holdings. WHEN the portfolio has more, THE wallet panel SHALL show a button that gives the number of assets and opens the Portfolio page.

### Requirement 23: Wallet tools

**User Story:** As a user, I want the agent to send tokens, call contracts and clean up approvals the way I would with `cast`, so that I can manage the whole wallet from chat while the agent never holds the key.

*Priority: Should (requested 2026-12-04)*

#### Acceptance Criteria

1. THE Daemon SHALL provide Read Tools for:
   - the native or ERC-20 balance of any address;
   - a read-only contract call, given a function signature and arguments;
   - a transaction and its receipt, with the ERC-20 transfers it made;
   - ENS name and address lookup;
   - the ERC-20 and Permit2 allowances the account has granted to the spenders the App knows of, or to a given spender.
2. THE Daemon SHALL provide Prepare Tools that:
   - send the native asset or an ERC-20 token to an address or ENS name;
   - call any contract function, given its signature and arguments, or raw calldata;
   - revoke an ERC-20 or Permit2 allowance;
   - wrap or unwrap the native asset.
3. Each of these Prepare Tools SHALL build, simulate and store a Pending Action. The action SHALL pass the same decoding, simulation, Policy check, approval and sign gate as a swap. No Tool SHALL run Foundry's `cast` or any other program, and no agent SHALL get a shell.
4. Adding a recipient to the Address Book SHALL be a Loosening Change. Removing one SHALL be a Tightening Change. Agents SHALL NOT change the Address Book.
5. Autopilot SHALL approve a send only to a recipient in the Address Book, within the per-transaction and daily caps. A send to any other address SHALL wait for the owner. The approval card SHALL say that the recipient is not saved, and whether it is a contract.
6. A contract call SHALL always wait for the owner, and Autopilot SHALL NOT approve one. Its approval card SHALL show:
   - the function and its arguments, when a signature was given;
   - the simulated balance changes, including NFTs;
   - any token, Permit2 or NFT operator approval it would grant.
7. IF a contract call would grant any approval, THEN THE Daemon SHALL refuse it.
8. A revoke SHALL only set an allowance to zero. A wrap or unwrap SHALL only convert between the native asset and the wrapped native token. Autopilot MAY approve either within the Policy.
9. Swaps, sends and contract calls SHALL count their outflow toward the per-transaction and daily caps, each token valued by quoting that amount of it into the reference stablecoin, from the source a swap would use. Wraps, unwraps and revokes SHALL count nothing.

### Requirement 24: Liquidity positions

**User Story:** As a user, I want the agent to show and manage my Uniswap liquidity positions, so that I can provide liquidity by asking, under the same checks as a swap.

*Priority: Should (requested 2026-12-04)*

#### Acceptance Criteria

1. THE Daemon SHALL list the account's Uniswap v3 positions, enumerated through the v3 position manager. Because the v4 position manager cannot list an owner's positions, THE Daemon SHALL list the v4 positions it minted for the account, the v4 position IDs the owner saved, and any v4 position ID an agent names.
2. Each listed position SHALL show its pair, fee tier, price range, whether the current price is inside the range, its token amounts, its uncollected fees, and its USD value with the price source and block. Closed positions, with no liquidity and no fees, SHALL be counted but not listed.
3. Pool lookup SHALL include v4 pools without hooks at the standard fee tiers. On v4, the native asset and the wrapped native token are different pools.
4. THE Portfolio page SHALL list the positions and include their value in the total. A `position_range` chart SHALL show the pair's price history with the position's range marked.
5. THE Daemon SHALL provide Prepare Tools, on v3 pools and on v4 pools without hooks, to:
   - open a position, with the range given as minimum and maximum prices, as a percentage either side of the current price, or as the full range;
   - add to a position;
   - remove part or all of a position, collecting its fees; removing all of it closes it;
   - collect a position's fees.
   THE Daemon SHALL build these transactions itself. On v3, the native asset is used as the wrapped native token.
6. A liquidity action SHALL pay the position NFT, every withdrawal and every fee claim only to the active account. THE Policy SHALL refuse any other recipient, even with the owner's approval.
7. Minimum amounts SHALL follow the Policy's maximum slippage. Before opening or adding to a position, THE Daemon SHALL quote the pair both ways for the deposit's value, from the source a swap would use, and SHALL refuse the deposit when the pool's price is further from the middle of those quotes than the pool's fee plus the Policy's maximum slippage, or when the pair cannot be quoted. THE Daemon SHALL provide a read tool that makes the same check for a pool and deposit size without preparing anything, and reports the pool's price, the market price, the band, the pool's reserves and liquidity, and the deposit's share of the pool.
8. Opening, adding to, removing, collecting from and rebalancing positions SHALL NOT count toward the per-transaction and daily caps. Autopilot MAY approve them within the rest of the Policy. THE Policy SHALL have an Autopilot deposit limit, by default $1,000 in 24 hours: Autopilot SHALL NOT sign an opening, addition or rebalance that would take the deposits signed in the last 24 hours, the owner's included, above it, or one that cannot be valued. Such a deposit SHALL wait for the owner, who MAY approve it. Raising the limit is a Loosening Change. Removing and collecting SHALL NOT be limited.
9. THE position managers SHALL be allowed contracts. Settings SHALL let the owner allow or remove each of the Chain Profile's Uniswap contracts; allowing one is a Loosening Change.
10. *(Should)* THE Daemon SHALL provide a Prepare Tool that rebalances a position to a new range in the same pool: remove all of it with its fees, swap toward the ratio the new range needs at the current price, and open the new range, shown and approved as one action. Nothing SHALL rebalance on its own.
    - THE Daemon SHALL build the swap itself, through the direct route, and refuse it under the same price-impact limit as a direct swap (11.8).
    - THE new position SHALL be sized from what the removal pays at the current price and the swap's minimum output, and SHALL take no more than its maximums. The market check (24.7) SHALL run at the price the swap leaves the pool.
    - THE Policy SHALL require the removal first and the new position last, with at most one swap between through the pinned router, approvals only for the swap's input and the deposit, each bounded, and every payment to the account. It SHALL measure the swap on its own simulated step: it pays the account at least its minimum output and takes no more than its input.
    - THE new position SHALL count toward the Autopilot deposit limit (24.8).
11. v2 pools and v4 pools with hooks SHALL NOT be used for liquidity actions. A v4 position in a pool with hooks SHALL be listed but not changed.
12. Opening or adding to a position SHALL deposit the amounts given at the current price, on v4 as on v3. On v4, where the liquidity is fixed in advance, the maximums MAY exceed the amounts given by what the Policy's maximum slippage allows WHEN the account holds that much, and SHALL otherwise stay within the amounts given.
13. Pool lookup and the pool check SHALL report each pool's swaps over about the last day, read from its swap events: the count, the volume, the fees traders paid and the part the pool's liquidity providers kept after any protocol fee, in USD at spot prices, with the hours the window covers. The pool check SHALL estimate the deposit's fees a day as its share of the pool's liquidity times those kept fees, and the yearly rate on the deposit's value, and SHALL say that the estimate assumes the price stays in range and the pool trades as it did. These figures are for comparison only: nothing signs on them, and a pool whose swaps cannot be read is reported without them.
