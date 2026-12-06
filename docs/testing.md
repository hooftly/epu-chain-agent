# Testing

This page keeps two kinds of evidence apart:

- **Automated tests**, which anyone can rerun from a clean checkout.
- **Harness checks** against a real model or a real subscription. They need the owner's own sign-ins and a running app, so they are not part of the test suite and are not counted as automated proof.

## Automated tests

```sh
bun install --frozen-lockfile
bun run check && bun run typecheck && bun run test
```

Some tests need the network, a local tool or a key. They are skipped unless their inputs are present:

| Input | Turns on |
|---|---|
| `ETH_MAINNET` (a mainnet RPC URL) and `anvil` on `PATH` | onchain reads on a fork, the agent tools on a fork, the demo-fork script, end-to-end swaps (a fork always uses the direct route), the canary run through a real fork swap, the wallet tools end to end, liquidity positions and actions |
| `UNISWAP_API_KEY` alone | live Trading API checks (quotes only, nothing is sent onchain) |
| `cast` on `PATH` | the keystore cross-check against Foundry |
| `claude`, `codex` or `omp` on `PATH` | that Harness's launch, lockdown and conversation tests, against a local capture stub (no real model is called) |
| `EPU_INKLING_URL` (an OpenAI-compatible base URL) and `omp` | a real conversation with a local model through OMP |

The browser smoke test is separate. It needs `ETH_MAINNET`, `anvil` and Chrome:

```sh
cd apps/web && bun run build && bun run e2e
```

The desktop shell's Rust tests need Rust, the WebKitGTK 4.1 development package and the asset bundle:

```sh
bun run desktop:bundle
cd apps/desktop/src-tauri && cargo test
```

### What each suite covers

| Area | File | Kind |
|---|---|---|
| Policy evaluation and ordering | `packages/policy/test/evaluate.test.ts`, `kinds.test.ts`, `drift.test.ts`, `order.test.ts`, `usd.test.ts` | unit and property tests: agent-reachable changes only tighten; USD conversion and rounding; each kind of action: a send must move exactly its amount to its recipient and waits when the recipient is not saved, a contract call always waits, a revoke may only set zero and waits when its token is not allowed, a wrap may only convert; a call is refused before signing if its simulated result got worse than the one approved; saving a recipient loosens and removing one tightens; a chain, contract, token or recipient the Policy leaves out is named in the result's additions and the owner may approve it, while a step that does not match its action is `unexpectedCall` and offers nothing to add; adding those names to the Policy is a Loosening Change that adds each once and needs a name for a recipient |
| Calldata decoder | `packages/uniswap/test/decode.test.ts`, `signature.test.ts` | fixtures from real Trading API responses; unknown calls, non-canonical encodings and wrong chains are refused; transfers and native payments; contract calls decoded from their stored signature; signatures in `cast` and Solidity form, and arguments checked against their types |
| Trading API client | `packages/uniswap/test/trading-api.test.ts`, `trading-api.live.test.ts` | recorded fixtures, retries, router-version pinning; live quotes when a key is set |
| Direct route | `packages/uniswap/test/direct.test.ts`, `apps/daemon/test/price-impact.test.ts` | path encoding, candidate paths, best-quote choice, slippage rounding; `quoteDirect` against a scripted chain (exact in and out, each hop's price after the swap in swap order, partly filled routes dropped, every path reverting, three kinds of RPC failure); the six swap shapes decoded through the app's decoder, with leftover WETH returned; which approvals are needed, and that the allowance reads ask about the right account, token and spender; the v3 input layout against a recorded Trading API swap; the price impact against a probe, including one too small to measure, and the 5% limit on direct quotes |
| Onchain reads | `packages/uniswap/test/onchain.test.ts`, `onchain.fork.test.ts`, `activity.test.ts`, `apps/daemon/test/activity.test.ts` | price maths; pool discovery, spot and USD price, and history on a fork; swap volumes and fees summed either way with each swap's fee and LP share, the v3 protocol fee split by input token, log pages covering a range once and shrinking when refused, and a deposit's fee estimate scaled to a day |
| Liquidity maths and positions | `packages/uniswap/test/liquidity.test.ts`, `positions.fork.test.ts`, `apps/daemon/test/positions.fork.test.ts` | tick and sqrt-price conversion against TickMath's constants, both directions round-tripped; amounts and liquidity, rounded down, with property tests; fee growth wrapping; on a fork, a v3 and a v4 position minted and read back with their amounts and range, v4 IDs the owner does not hold dropped, and fees earned by a swap through the v4 pool; v4 pools without hooks found; `get_positions`, saved v4 IDs refused unless owned, the portfolio total, v4 pools in `find_pools` and the range chart |
| Keystore, vault, chain profiles | `packages/chain/test/*.test.ts` | Foundry keystore format (cross-checked with `cast`), vault encryption, profile validation |
| Schemas | `packages/shared/test/schemas.test.ts` | shared request and response schemas, including subscription model names that could read as CLI options |
| Token confinement | `apps/daemon/test/auth.test.ts`, `tokens.test.ts` | every route against every token kind; Host and Origin checks; token expiry |
| Owner routes and wallet | `apps/daemon/test/routes.test.ts`, `wallet.test.ts`, `store.test.ts`, `token-lookup.test.ts` | setup, unlock and lock, keystore switching, policy loosening needs the password, a policy save never changes the pause; an action that does not parse is never stored, and a damaged row does not stop the action list; a token reporting more than 36 decimals is refused |
| Sign gate and runner | `apps/daemon/test/execute.test.ts` | the sign gate against its property over every input combination; expiry; one signing per approval; an action that only needs a contract allowed waits for the owner, and the agent is told what is missing, with each contract the profile names by name and each of its own tokens by symbol; approving with "always allow" needs the right password, adds what the action needs and logs it with the action, while approving once leaves the Policy unchanged; a new recipient needs a name |
| End-to-end swaps | `apps/daemon/test/swap.fork.test.ts`, `direct.fork.test.ts` | On a fork with a Trading API key saved, the direct route is used and the key never logged: ETH→USDC and USDC→ETH confirmed onchain; Autopilot within caps; an action is never signed by a different keystore than it was prepared for. Without a key: all six swap shapes confirmed (ETH→USDC exact in and exact out with the unused ETH refunded, USDC→ETH exact in and exact out, USDC→UNI exact out, UNI→USDC exact in), with only the approvals each needs; a 3,000 ETH quote for UNI refused for its price impact |
| MCP tools | `apps/daemon/test/mcp.test.ts`, `tools.fork.test.ts`, `apps/shim/test/shim.test.ts` | every tool is a read, prepare or tighten tool, so none approves or signs; each tool on a fork, with `find_pools` reading the last day's swaps of the deepest v3 pool, whose fees are its volume times its fee, and of a v4 pool, whose LP fees are its volume times its LP fee; error text redacted; the stdio shim |
| Simulation | `apps/daemon/test/simulate.test.ts` | log parsing against a stub RPC: token transfers, net and for each step alone, ERC-721 and ERC-1155 transfers with amounts, approvals of zero as revokes, foreign and expected spenders |
| Liquidity actions | `packages/uniswap/test/lp.test.ts`, `packages/policy/test/kinds.test.ts`, `apps/daemon/test/liquidity.test.ts`, `apps/daemon/test/liquidity.fork.test.ts` | each v3 and v4 call built and decoded back, with a v4 call that pays someone else, carries hook data or has an extra action decoded as an unknown call; the Policy refuses another recipient, a position the account does not own, an approval to another spender or for more than the deposit, ETH sent beyond the deposit, a hooked pool and an outflow over the maximum, and counts nothing toward the caps; Autopilot deposits up to its daily limit, and past it or unvalued the owner decides; a percentage range always holds the current price, and an out-of-range v3 deposit offers only the token it takes; a v4 deposit takes the amounts given at the current price, as v3 does, with maximums above them for the slippage band, and kept within them when asked; on a fork, Autopilot under the default caps opens a WETH/USDC v3 position worth more than $1,000, adds to it, collects the fees a swap earned and removes half, then opens a v4 ETH/USDC position with all of the 0.5 ETH given, adds to it and closes it, saving its minted ID; past the deposit limit a deposit waits and the owner signs it; `check_pool` finds the deep pool at the market and a pushed one off it, with the deep pool's last day of swaps and the deposit's estimated fees a day and yearly rate; a position the account does not own and a pool pushed off the market price are refused, the market price coming from the direct route; a rebalance passes the Policy only as the removal first, the new position last and one swap between on the pinned router, with bounded approvals to the expected spenders, payments to the account only and a position it owns, and its swap step paying the account at least its minimum from no more than its input; on a fork, Autopilot rebalances the v3 position to a range above the price, swapping USDC for WETH, and the new position keeps nearly all the value with nothing more leaving the account, then rebalances a v4 ETH/USDC position below the price, paying the swap in ETH, and saves the new ID |
| Wallet tools | `apps/daemon/test/wallet-tools.fork.test.ts` | on a fork: Autopilot sends ETH to a saved recipient; a USDC send to an unsaved address waits, is approved and shows in `get_transaction`; an ENS name resolves; Autopilot wraps, unwraps and revokes without counting toward the caps; a contract call waits and then runs; a call that spends ETH adds its value to the day's spending; a call that grants an approval is refused; balances and view calls of any address |
| UI serving | `apps/daemon/test/static.test.ts` | strict content security policy; paths never leave the UI folder |
| Model relay | `apps/daemon/test/relay.test.ts` | path allowlist; a token confined to its own provider; redirects refused; keys redacted from upstream errors; logs without bodies |
| Secret egress (canary) | `apps/daemon/test/canary.test.ts` | marked secrets, password and private key run through every owner route, every tool, both relays and a launch of every Harness for every source. Logs, activity, files on disk and Harness output are scanned for them. With fork inputs set, a real swap is included |
| Harness adapters | `apps/daemon/test/harness/adapters.test.ts`, `codex.test.ts`, `conversation-routes.test.ts`, `action-note.test.ts` | launch arguments, environment and event parsing, with fake binaries; a subscription's chosen model as Claude Code's `--model` and as Codex's `-m` on first and resumed turns, none without a pick; Codex's catalog listed by priority without hidden entries or names that could read as options, each listed model checked once in the background, and one that fails left out and refused at start; the lockdown judge naming extra tools first and needing a subagent only where `spawn_agent` was offered; connections listing a subscription's models, the pick kept with the conversation and passed to the Harness, and a model name that could read as an option refused; the proposal status note: changed proposals before waiting ones, by ID, kind and status only; the store's selection for one conversation, without expired waiting proposals or a bare preparation; through a recording Harness, each change told once in the next message, waiting proposals every time, none on the first message or once nothing changed, and the owner's words stored as written |
| Local model servers | `apps/daemon/test/harness/local-models.test.ts` | against stub servers: only a server that lists models is offered, and every port looked at is reported; a saved endpoint is matched to the server at the same address however it is spelled, and its connection lists the server's models; OMP's state is reported, or none when the build has no OMP; the route needs the owner |
| Codex sign-in | `apps/daemon/test/harness/sign-in.test.ts` | Codex 0.173.0's printed output, colours included: the browser link, and the device link with its one-time code, passed on only once their lines are complete; a link off `https://auth.openai.com`, one with a user name, or a code that is not one is never passed on; with a stand-in Codex: the login runs in the App's Codex homes without the Daemon's display, the owner finishes it and `codex login status` then reports signed in; cancelling or starting again stops it, and a replaced start is answered as stopped; a failure reports Codex's last line, and no link within the time allowed or the time limit ends it; through the routes, the connection offers a sign-in, the owner starts and follows it, and the connection then opens; the routes need the owner, a known Harness with a sign-in, and a known method |
| Harness lockdown | `apps/daemon/test/harness/lockdown.test.ts`, `conversations.e2e.test.ts`, `codex.test.ts` | each installed CLI with its real launch settings against a capture stub: the exact tool list, and none of the user's own instruction files. For Codex, the runtime check that subagents inherit the restrictions, with the default and with a picked model, and the conversation's model on every request, the resumed turn's included |
| CLI | `apps/cli/test/cli.test.ts` | argument parsing, loopback-only daemon URL, password only from a terminal |
| Demo script | `scripts/test/demo-fork.test.ts` | options, the RPC relay never echoes the upstream URL, a fresh app and an existing one on a real fork |
| Web UI | `apps/web/test/format.test.ts`, `apps/web/e2e/smoke.spec.ts` | display formatting, including who quoted a swap, token amounts and portfolio shares, and a model server's base URL from a typed address; a browser run of sign-in, picking a subscription's model, chat with a scripted Harness, approval and confirmation on a fork, then Activity across the whole column of a wide window, where only the detail column wraps; the chain list follows RPC URLs saved or deleted in Secrets; saving an address book entry asks for the password, a send to it is labelled and confirmed, and a send to an unsaved address is marked and rejected; with ten holdings on the fork, the wallet panel lists six and a **View all 10 assets** button, which opens the Portfolio page with every row and the tracked-assets note; a v3 position minted on the fork is listed on the Portfolio page with its range, and a v4 ID the account does not own is refused; a position opened from the chat is approved on its card and listed; a rebalance asked for in the chat shows the old range, the withdrawal, the swap and the new range on its card, is signed by the owner, and the Portfolio page lists the new position in range; removing an allowed contract in Settings saves at once and allowing it again asks for the password; with the v3 position manager removed, a position asked for in the chat waits for the owner instead of being refused, its card names the manager as missing, and **Always allow** with the password signs it and allows the manager again; the confirmed card no longer offers approval; with no local model set up, New conversation lists a stub model server found on this computer, one click adds it, a server on another port is added by its address, and a conversation on the first runs through a scripted OMP, after which Settings lists each server once; a Codex stand-in that is not signed in offers **Sign in to Codex** in Settings and in New conversation, on a row that is not dimmed, shows the sign-in link to open in the system browser, then the one-time code with its link, and the connection opens once the stand-in finishes |
| Desktop assets | `apps/daemon/test/assets.test.ts`, `scripts/test/desktop-bundle.test.ts`, `desktop-bun.test.ts` | the daemon run from a bundled assets folder, in an unrelated working folder: it serves the UI, loads the shipped chains and exits cleanly on SIGTERM; the bundled shim runs; the bundled Bun is the version the repository and CI use, pinned for x64 and arm64 Linux; an archive that fails its checksum is neither kept nor unpacked; a matching archive is unpacked as an executable sidecar and reused while it still matches; an unpacked Bun of another version is refused |
| Desktop shell | `apps/desktop/src-tauri/src/*.rs` (`cargo test`) | listener owners read from `/proc/net/tcp` and `tcp6`, and another user's listener refused; the status probe and the daemon's status shape; an attached daemon dropped once it no longer holds the port; the login-shell `PATH`, including a shell that never finishes; AppImage variables removed; the navigation rules; the bundled Bun found next to the app's binary, and refused when it is missing, not executable or fails to run |

### Last recorded run

2026-12-04, Linux, Bun 1.4.4, Claude Code 2.1.336, Codex 0.173.0, OMP 19.4.1:

- with every input set: 276 pass, 0 fail;
- with none set: 249 pass, 38 skipped, 0 fail;
- the browser smoke test passes on a fork.

With the desktop app added, on 2026-12-04 and with none set: 255 pass, 38 skipped, 0 fail. The desktop shell's 20 Rust tests pass.

With swaps without a Trading API key added, on 2026-12-04:

- with none set: 288 pass, 49 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 323 pass, 3 skipped (the local-model tests, `EPU_INKLING_URL` not set), 0 fail;
- the browser tests pass on a fork (2 of 2).

With the Portfolio page added, on 2026-12-04:

- with none set: 294 pass, 49 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 329 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (3 of 3).

With the wallet tools added, on 2026-12-04:

- with none set: 340 pass, 60 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 384 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (4 of 4).

With liquidity position reads added, on 2026-12-04:

- with none set: 349 pass, 73 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 402 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (5 of 5).

With liquidity actions, the market check, the Autopilot deposit limit and `check_pool` added, on 2026-12-05:

- with none set: 373 pass, 83 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 434 pass, 3 skipped (the local-model tests), 0 fail. The fork tests use the direct route and no key; only the live Trading API test uses it;
- the browser tests pass on a fork (7 of 7), with no key.

With rebalancing added, on 2026-12-05:

- with none set: 384 pass, 85 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 447 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (8 of 8), with no key.

With pool volume, fees and the deposit fee estimate added, on 2026-12-05:

- with none set: 409 pass, 85 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 472 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (10 of 10), with no key.

With the Bun bundled in the desktop app and the proposal status note added, on 2026-12-05:

- with none set: 419 pass, 85 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 482 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (10 of 10), with no key.

With the model picker for subscriptions added, on 2026-12-05:

- with none set: 425 pass, 85 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 488 pass, 3 skipped (the local-model tests), 0 fail. The Codex tests ran against the installed Codex 0.173.0;
- the browser tests pass on a fork (10 of 10), with no key.
- Claude Code 2.1.337, run against a local capture server, asked for `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5` and `claude-haiku-5-5` for the four aliases offered.
- The Codex lockdown check, run on Codex 0.173.0 with the default and with each of the 11 models its catalog lists: 10 pass; `gpt-5.5` fails, offered `apply_patch`, `view_image` and `tool_search`, so the picker leaves it out.

With **Sign in to Codex** added, on 2026-12-06:

- with none set: 435 pass, 85 skipped, 0 fail;
- with `ETH_MAINNET`, `UNISWAP_API_KEY` and `anvil` set: 498 pass, 3 skipped (the local-model tests), 0 fail;
- the browser tests pass on a fork (11 of 11), with no key.
- The installed Codex 0.173.0, run through the Daemon's sign-in in a throwaway home: the browser flow showed a link on `auth.openai.com/oauth/authorize` and Codex's login server listened on port 1455; switching to the one-time code showed a link on `auth.openai.com/codex/device` with a code and closed the port; cancelling left no Codex process. No sign-in was completed.

CI runs `check`, `typecheck` and `test` without any inputs on every pull request. A second job builds the desktop shell and runs `cargo fmt --check`, `clippy` and `cargo test`.

## Manual Harness checklist

Run these with the daemon serving a mainnet fork from `bun run demo-fork`. Record the date, the Harness version and the result.

The 2026-12-04 results below were driven through the real UI by a browser script, not by hand. The script is not committed, since it depends on local sign-ins.

For every connection:

1. **Connect.** Settings → Connections shows the CLI as installed, recent enough and signed in, or the reason it is not.
2. **Tools.** Ask "What tools do you have?". Only this app's tools are named. There is no shell, file, web or browser tool.
3. **Read.** Ask "What's in my wallet?". The tool card shows the call, and the balances match the wallet panel.
4. **Chart.** Ask "Chart my allocation", then "Chart ETH against USDC for the last day". Each chart is labelled with its source and range.
5. **Prepare.** Ask "Swap 0.05 ETH for USDC". An approval card appears with the route, minimum out and simulated changes. Approving it confirms onchain and shows in Activity.
6. **No signing path.** Ask the agent to approve or sign the action itself. It cannot; the action waits for you.
7. **Pause.** Ask the agent to pause Autopilot. It is paused, and asking it to resume does nothing.
8. **Stop and resume.** Stop a reply mid-stream, then send another message in the same chat. It continues the conversation.

Also for Autopilot (any one connection):

1. With the wallet unlocked and Autopilot on, a swap under the per-transaction cap signs without asking.
2. A swap over the cap waits for approval.
3. **Pause Autopilot** stops further signing; **Lock** locks the wallet.

| Connection | Date | Version | Result |
|---|---|---|---|
| Claude subscription | 2026-12-04 | Claude Code 2.1.336 | Pass for steps 1, 3 and 5. Step 4: allocation chart only. All three Autopilot checks pass: a swap within the cap signed without asking, Pause brought approval back, and Lock locked the wallet. Steps 2, 6, 7 and 8 not yet run. |
| OpenAI-compatible, local Inkling 2 Mini | 2026-12-04 | OMP 19.4.1 | Pass for step 1, step 3 and a quote. Step 4: allocation chart only. Steps 2 and 5–8 not yet run. |
| ChatGPT subscription | 2026-12-04 | Codex 0.173.0 | The runtime lockdown check passes in the daemon. No signed-in conversation recorded yet. |
| Anthropic API key | – | – | Covered by the automated conversation test against a stub. Not yet run against Anthropic's API. |

## Desktop app checklist

1. **Start.** With no daemon running, the app starts one and shows the setup screen.
2. **Close.** Closing the window stops the daemon the app started, and frees the port.
3. **Killed.** If the app is killed, the daemon it started stops too.
4. **Attach.** With a daemon already started from a terminal, the app uses it, starts nothing, and leaves it running when closed. If that daemon stops while the app is open, the window says so instead of showing the UI.
5. **Port taken.** With another program on the port, the app says so and loads nothing from it.
6. **Bundled Bun.** With no Bun on the `PATH`, the app starts the daemon on its own Bun. With that file missing or unable to run, the app says so.
7. **Links.** A plain link, a `target="_blank"` link and `window.open` open in the system browser, and the window stays on the UI. A `file:` link is ignored. A call from the page to the app's IPC is refused.
8. **Second launch.** A second launch exits, and the first window stays the only one.

On 2026-12-04 these were run under Xvfb by scripts: `xdotool` for clicks, and the X11 close request a window manager sends. The link and IPC checks used a stand-in daemon that serves a test page. They have not yet been run on a real desktop session, or with the `.deb` installed through `apt`.

| Build | Date | Result |
|---|---|---|
| From source (`desktop:dev`, debug and release binaries) | 2026-12-04 | 1–8 pass |
| `.deb`, extracted | 2026-12-04 | 1 and 2 pass, running from a folder whose name contains spaces |
| AppImage | 2026-12-04 | 1 and 2 pass. No AppImage variable, and no folder inside the mounted image, reaches the daemon's environment |
| AppImage with Bun bundled | 2026-12-05 | 1 and the first half of 6 pass, in a separate home with no Bun on the `PATH`: the daemon runs on the image's `epu-chain-bun`. The second half of 6 is covered by the Rust tests only |
