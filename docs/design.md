# Design Document: EPU Chain Agent

## Overview

EPU Chain Agent is a local app with three parts: a **Daemon**, a web **UI**, and a **CLI**. The Daemon has four jobs:

- it holds every Secret;
- it serves deterministic Uniswap and portfolio Tools over MCP;
- it relays model traffic for API-key users;
- it signs transactions only under the owner's Policy.

The App contains no agent of its own. Each conversation starts an unmodified agent CLI (a Harness), which is connected to the Daemon's tools and nothing else. The App treats every Harness as untrusted.

### Key Design Decisions

1. **Every agent is an outside process.** All agents reach Tools through one MCP server with a per-session token. The App has no in-process agent path, so every Harness gets the same tools and the same protections automatically (Req 6.1, 14.3).
2. **Harness by inference vendor.**
   - A Claude subscription or Anthropic API key runs on Claude Code.
   - A ChatGPT subscription runs on Codex CLI.
   - Any OpenAI-compatible endpoint, including local Inkling 2 Mini, runs on OMP.
   - Claude on cloud providers (Bedrock, Agent Platform, Foundry) is allowed by Req 6.5 but left out of the hackathon build, because the relay would need their signing schemes.

   (Req 6.2–6.5)
3. **API keys stay behind a loopback relay.** A Harness using an API key gets the relay URL and a per-session Relay Token, not the key. Claude Code reaches the relay through its documented `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` gateway settings. OMP reaches it through a provider entry in an App-owned `models.yml`. Subscription traffic never touches the relay (Req 7.3, 8).
4. **The owner password is the wallet password.**
   - The active account's Foundry keystore password does three things:
     - it opens the encrypted vault of Secrets;
     - it signs the owner into the UI or CLI;
     - it authorizes every Loosening Change.
   - The user has one password to remember. An agent with shell access finds only encrypted files.

   (Req 3.1, 5, 13.2)
5. **Opening the vault is separate from unlocking signing.** After the owner signs in, Read and Prepare Tools work, but nothing signs until the owner unlocks. Locking discards the key and leaves the vault open, so agents can keep reading (Req 5.3–5.6).
6. **Signing covers transactions only.** The Daemon never signs typed data or messages. Token approvals are plain transactions:
   - an ERC-20 `approve` to Permit2;
   - an onchain `Permit2.approve`, which the Trading API returns when asked with `generatePermitAsTransaction: true`.

   This keeps the Policy decoder small (Req 12.4).
7. **Classic onchain routing only.** Quotes request `protocols: ["V2","V3","V4"]`, and the Daemon rejects any quote whose `routing` is not `CLASSIC`. UniswapX orders never reach the signer (Req 11.6).
8. **Pinned router.**
   - Every Trading API call sends `x-universal-router-version: 2.1.2`.
   - The Chain Profile allowlists the matching router. On mainnet that is `0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85`, checked onchain on 2026-12-03: its code is present and `poolManager()` returns the v4 PoolManager.
   - A swap whose `to` is anything else is refused.
9. **Simulation decides; decoding confirms.**
   - Every Pending Action is simulated as a bundle with `eth_simulateV1` and `traceTransfers: true`. On 2026-12-03 this worked on the mainnet RPC and on Anvil 1.9.0.
   - The Policy reads the account's net token changes from that simulation. A minimal decoder confirms each transaction's target, selector and approval spender.
   - Payment to any other recipient shows up as missing inflow.
10. **Policy values come from quotes, displays from spot.** An outflow counted toward the USD caps is valued by quoting that amount into the reference stablecoin, from the source a swap would use. A quote takes the best price across pools, so shrinking a trade below the cap means pushing every route, not one pool. An earlier design used a 30-minute TWAP of the pool with the most in-range liquidity, which a narrow position fakes cheaply. Portfolio displays use the spot price at a stated block. Without a quote, Autopilot asks instead of signing (Req 12.3, 13.1, 23.9).
11. **Price history from the chain itself.** The Daemon samples a v3 pool's `slot0` at evenly spaced past blocks with historical `eth_call`. No third-party price API is needed. On 2026-12-03 the mainnet RPC answered calls 200,000 blocks back (Req 10.6).
12. **Tool cards come from the Daemon's record.** The Daemon stores each Tool call it serves. The UI draws cards and charts from that record, never from a Harness's stream, so every Harness shows identical results (Req 9.3, 9.5, 15.2).
13. **Fork keys stay on forks.** A Keystore created for the demo is marked fork-only. The signer refuses to use a fork-only Keystore on a real chain, and refuses a normal Keystore on a fork profile. A fork of mainnet keeps chain ID 1, so a transaction signed there would also be valid on mainnet (Req 19).
14. **Every Harness gets only the App's tools.** Each Harness starts with its built-in tools turned off and its own home folders separated from the user's, so it sees only the `epu` tools and the App's instructions. This was checked on 2026-12-03 by capturing each Harness's actual model request (see Harness adapters). Even Codex loses its shell this way: with `shell_tool` and `unified_exec` turned off, it has no tool that can read local files (Req 14.5).
15. **One schema, no migrations.** SQLite holds conversations, tool records, Pending Actions and the Activity Log. A schema version check refuses an incompatible database with reset instructions.
16. **`cast`'s abilities, not `cast` itself.** The wallet tools (Req 23) cover what an owner would do with `cast send`, `cast call`, `cast balance`, `cast tx` and `cast resolve-name`, but the Daemon does the work with viem. Running `cast` would need a shell, which the Harness lockdown removes, and signing through it would put the key or password on another process's command line or in a file. Every write still becomes a Pending Action and goes through the one sign pipeline (Req 23.3).
17. **Sends are the one way funds leave the account.** Swaps, wraps and unwraps can only pay the account itself. A send names its recipient, and the Policy checks the decoded transfer against it. Autopilot sends only to Address Book entries, and contract calls always wait for the owner (Req 23.4–23.7).

## Architecture

### Components and trust boundaries

```mermaid
flowchart LR
  subgraph Owner["Owner (trusted input)"]
    UI[Web UI<br/>owner token in memory]
    CLI[CLI<br/>TTY password prompt]
  end
  subgraph Daemon["Daemon (holds Secrets)"]
    API[Owner API<br/>/api/owner/*]
    OPEN[Open API<br/>status, lock, pause]
    MCP[MCP server<br/>/mcp]
    RELAY[Model relay<br/>/relay/*]
    VAULT[(Vault<br/>AES-GCM)]
    SIGNER[Signer<br/>key in memory]
    POLICY[Policy engine]
    TOOLS[Tool registry]
    PA[(SQLite<br/>actions, log, chats)]
  end
  subgraph Untrusted["Harness sessions (untrusted)"]
    CC[Claude Code]
    CX[Codex CLI]
    OMP[OMP]
    SHIM[MCP stdio shim]
  end
  UI --> API
  UI --> OPEN
  CLI --> API
  CLI --> OPEN
  CC & CX & OMP --> SHIM --> MCP
  CC -- API key users --> RELAY
  OMP --> RELAY
  CC -- subscription --> ANTH[(Anthropic)]
  CX -- subscription --> OAI[(OpenAI)]
  RELAY --> UP[(Anthropic API /<br/>OpenAI-compatible endpoint)]
  MCP --> TOOLS --> PA
  TOOLS --> RPC[(Chain RPC)]
  TOOLS --> TAPI[(Uniswap Trading API)]
  API --> POLICY --> SIGNER
  SIGNER --> RPC
  VAULT -.-> TOOLS & RELAY & SIGNER
```

Each credential reaches a different set of routes:

- **No credential:** `/api/status`, the open tightening routes (`lock`, `pause`, `reject`), and first-run setup.
- **Session Token:** `/mcp` only.
- **Relay Token:** `/relay/*` only.
- **Owner token:** everything under `/api/owner/*`. Loosening routes also require the password in the request body.

### Vault and signer states

```mermaid
stateDiagram-v2
  [*] --> Sealed: daemon starts
  Sealed --> Locked: owner signs in (password)
  Locked --> Unlocked: unlock (password)
  Unlocked --> Locked: lock / auto-lock
  Locked --> Sealed: daemon stops
  Unlocked --> Sealed: daemon stops
  note right of Locked: Vault open, Tools work,<br/>no key in memory
  note right of Unlocked: Key in memory,<br/>signing allowed by Policy
```

Pausing is not a wallet state. It stops Autopilot only, leaves the lock state unchanged, and the owner can still approve actions by hand.

### Pending Action lifecycle

```mermaid
stateDiagram-v2
  [*] --> Prepared: prepare_* tool
  Prepared --> AwaitingApproval: Ask mode, or Autopilot check fails
  Prepared --> AutoApproved: Autopilot, unpaused, unlocked, Policy passes
  AwaitingApproval --> Approved: owner approves in UI
  AwaitingApproval --> Rejected: owner rejects
  Prepared --> Expired: past expiresAt
  AwaitingApproval --> Expired: past expiresAt
  Approved --> Signing
  AutoApproved --> Signing
  Signing --> RefusedByPolicy: re-decode / re-simulate / Policy fails
  Signing --> Submitted: tx broadcast (one per step)
  Submitted --> Signing: next step in bundle
  Submitted --> Confirmed: last step mined, status 1
  Submitted --> Failed: reverted or dropped
  RefusedByPolicy --> [*]
  Rejected --> [*]
  Expired --> [*]
  Confirmed --> [*]
  Failed --> [*]
```

### Swap sequence (Ask Every Time)

```mermaid
sequenceDiagram
  participant U as User
  participant H as Harness
  participant D as Daemon
  participant T as Trading API
  participant C as Chain RPC
  U->>H: "swap 0.5 ETH to USDC"
  H->>D: MCP get_quote
  D->>T: POST /quote (protocols V2,V3,V4)
  T-->>D: CLASSIC quote
  D-->>H: quote summary (record → UI card)
  H->>D: MCP prepare_swap
  D->>T: /check_approval, /quote, /swap
  D->>C: eth_simulateV1 bundle (traceTransfers)
  D-->>H: pendingActionId + summary
  D-->>U: approval card (decoded calls, deltas, Policy result)
  U->>D: approve (owner token)
  D->>C: re-simulate, re-check Policy
  D->>C: sign + send each step, wait for receipt
  D-->>U: Activity entry, tx hash, explorer link
  D-->>H: (next get_pending_action shows Confirmed)
```

## Components and Interfaces

### Repository layout (all new)

```text
apps/
  daemon/            Bun HTTP server: owner API, MCP server, relay, signer
    src/server.ts        route table, loopback + Host/Origin checks
    src/owner/           login, unlock, policy, approvals, secrets, keystores
    src/mcp/             MCP server and tool registration
    src/relay/           model relay
    src/harness/         adapters: claude-code.ts, codex.ts, omp.ts, launch.ts
    src/actions/         pending actions, simulation, signing pipeline
    src/store/           SQLite schema and queries
  web/               Vite + React UI
  cli/               `epu-chain` command
  shim/              MCP stdio ↔ HTTP bridge given to Harnesses
  desktop/           Tauri 2 shell: a window around the UI that starts and stops the Daemon
packages/
  shared/            zod schemas and types shared by daemon, web, cli
  chain/             viem clients, chain profiles, keystore, vault crypto
  uniswap/           Trading API client, onchain reads, calldata decoders
  policy/            pure Policy evaluation and tighten/loosen ordering
chains/              chain profile JSON (mainnet, mainnet-fork)
scripts/             demo fork setup (`demo-fork.ts`), desktop asset bundle (`desktop-bundle.ts`)
docs/                requirements.md, design.md, tasks.md, AI attribution
```

The stack is Bun 1.4 workspaces and TypeScript. Main libraries:

- the web UI: Vite, React 19, `@base-ui/react`, `lucide-react`, `react-markdown` with `remark-gfm`, and Recharts for charts;
- chain access: viem 2.x;
- MCP: `@modelcontextprotocol/server` and `@modelcontextprotocol/client`;
- validation: zod 4;
- keystore files: ethers 6 (`encryptKeystoreJson` and `decryptKeystoreJson`) for Web3 Secret Storage v3;
- formatting: Biome.

Versions are pinned when the project is scaffolded.

### Daemon HTTP surface

The Daemon binds `127.0.0.1:4870` by default (configurable) (Req 1.1). It rejects any request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>`, and any request whose `Origin` is present and is not the UI origin. This blocks DNS rebinding and cross-site requests from web pages.

| Route | Auth | Loosening | Purpose | Req |
|---|---|---|---|---|
| `GET /api/status` | none | – | lock/seal state, mode, paused, active chain and account, pending count | 1.4, 17.2 |
| `POST /api/setup/keystore` | none, only while no keystore exists | – | first-run create or import | 4 |
| `POST /api/owner/login` | password | yes | opens the vault; returns an owner token | 1.2, 5.1 |
| `POST /api/owner/unlock` | owner token + password | yes | decrypts the key into memory | 5 |
| `POST /api/lock` | none | no | discards the key | 5.4 |
| `POST /api/pause` | none | no | pauses Autopilot | 13.3, 13.4 |
| `POST /api/owner/resume` | owner token + password | yes | resumes Autopilot | 13.2 |
| `PUT /api/owner/policy` | owner token (+ password if loosening) | if loosening | replaces the Policy | 13 |
| `POST /api/owner/actions/:id/approve` | owner token (+ password if locked, or with `remember`) | – | approves and signs one action; with `remember`, first adds what it needs to the Policy | 12.2, 12.7 |
| `POST /api/actions/:id/reject` | none | no | rejects one action | 12.2 |
| `GET/PUT /api/owner/secrets/:name` | owner token | – | write-only; GET returns `{set: true, hint: "…a1f"}` | 3.4 |
| `GET/POST /api/owner/keystores` | owner token | – | list, create, import key, import from the Foundry directory | 4 |
| `GET/PUT /api/owner/chains` | owner token | adding a chain is loosening | Chain Profiles, each with the Uniswap contracts Settings can allow | 2, 24.9 |
| `GET/POST /api/owner/conversations` | owner token | – | list and create (with a Model Connection) | 6.7, 9.4 |
| `GET /api/owner/local-models` | owner token | – | model servers answering at their usual ports on 127.0.0.1, and OMP's state | 6.9 |
| `GET/POST/DELETE /api/owner/sign-in/:harness` | owner token | – | a Harness's own sign-in: start it (`browser` or `device`), read how it is going, or cancel it. Only Codex has one | 7.8 |
| `POST /api/owner/conversations/:id/messages` | owner token | – | sends user text to the Harness | 9 |
| `POST /api/owner/conversations/:id/interrupt` | owner token | – | interrupts the Harness turn | 9 |
| `GET /api/owner/events` | owner token | – | SSE (`fetch` stream) of chat deltas, tool records, actions, activity | 9.1 |
| `GET /api/owner/activity` | owner token | – | filtered Activity Log | 16.4 |
| `GET /api/owner/positions` | owner token | – | the same read as `get_positions` | 24.1, 24.4 |
| `PUT /api/owner/positions/v4` | owner token | – | saves the v4 position IDs listed for the account; each must be owned by it | 24.1 |
| `POST /mcp` | Session Token | – | MCP Streamable HTTP | 14 |
| `POST /relay/anthropic/v1/messages[/count_tokens]` | Relay Token | – | Anthropic relay | 8 |
| `POST /relay/openai/v1/chat/completions`, `GET /relay/openai/v1/models` | Relay Token | – | OpenAI-compatible relay | 8 |

**Tokens.** Every token is 32 random bytes, base64url-encoded. The Daemon keeps only their SHA-256 hashes, in memory, each tagged with its kind:

- `owner`: expires after 12 hours idle or when the Daemon restarts;
- `session` and `relay`: revoked when the Harness session ends.

A token of one kind is refused on every other route family (Req 1.3, 8.3, 14.2).

### Owner password, vault and keystore (`packages/chain`)

```ts
// keystore.ts
// Foundry's own files record no address, so it is null until the first unlock.
export interface KeystoreRef { name: string; path: string; address: Address | null }
export function listFoundryKeystores(dir = `${HOME}/.foundry/keystores`): Promise<KeystoreRef[]>;
export function createKeystore(name: string, password: string, opts?: { dir?: string; scryptN?: number }): Promise<KeystoreRef>;
export function importPrivateKey(name: string, password: string, privateKey: Hex, opts?: { dir?: string; scryptN?: number }): Promise<KeystoreRef>;
export function decryptKeystore(ref: KeystoreRef, password: string): Promise<{ address: Address; privateKey: Hex }>; // throws WrongPassword

// vault.ts
export interface VaultFile {
  version: 1;
  owner: Address;                 // keystore account the vault is bound to
  kdf: { name: "scrypt"; N: 131072; r: 8; p: 1; salt: string };
  cipher: { name: "aes-256-gcm"; iv: string; tag: string };
  ciphertext: string;             // JSON: Record<SecretName, string>
}
export type SecretName =
  | `rpc.${string}`               // per Chain Profile id
  | "uniswap.tradingApiKey"
  | "anthropic.apiKey"
  | `openai.${string}.apiKey`;    // per OpenAI-compatible source
export class Vault {
  static create(path: string, owner: Address, password: string): Promise<Vault>; // refuses an existing file
  static open(path: string, password: string): Promise<Vault>;                     // throws WrongPassword
  get(n: SecretName): string | undefined; set(n: SecretName, v: string): Promise<void>; delete(n: SecretName): Promise<void>;
  names(): SecretName[]; hint(n: SecretName): string | null;                       // last 3 characters
  rebind(newOwner: Address, oldPassword: string, newPassword: string): Promise<void>;
}
```

- **Where Keystores live.** Created Keystores are written to `~/.foundry/keystores/<name>` in Web3 Secret Storage v3 format, using scrypt. That means `cast --account <name>` works with the same password (Req 4.4).
  - An existing name is never overwritten.
  - An empty password is rejected before any file is written (Req 4.3).
  - Fork-only status is recorded in the App's database, not in the file.
- **Where the vault lives.** The vault is at `$XDG_DATA_HOME/epu-chain-agent/vault.json`, with file mode 0600. Its key is scrypt(owner password, vault salt).
  - The owner, salt and scrypt settings are bound in as GCM authenticated data, so editing any of them stops the vault from opening.
  - Switching the active account to another Keystore takes both passwords and re-encrypts the vault.
- **Signing in.** The Daemon decrypts the Keystore to check the password, then discards the key unless the owner chose "unlock".
- **The decrypted key.** It is held as a viem `LocalAccount` inside the signer module, which exports only `signTransaction`. Locking drops the reference (Req 5.3, 5.6).

### Chain profiles (`chains/*.json`, `packages/chain/profiles.ts`)

```ts
export const ChainProfile = z.object({
  id: z.string(),                      // "mainnet", "mainnet-fork"
  chainId: z.number().int(),
  name: z.string(),
  fork: z.boolean().default(false),
  rpcSecret: z.string(),               // vault key, e.g. "rpc.mainnet"
  explorer: z.string().url(),
  nativeSymbol: z.string(),
  wrappedNative: Address,
  referenceStable: Address,            // USD reference, e.g. USDC
  multicall3: Address,
  uniswap: z.object({
    tradingApi: z.boolean(),
    universalRouter: z.object({ version: z.literal("2.1.2"), address: Address }),
    permit2: Address,
    v3Factory: Address, v3QuoterV2: Address, v3PositionManager: Address,
    v4PoolManager: Address.optional(), v4Quoter: Address.optional(),
    v4StateView: Address.optional(), v4PositionManager: Address.optional(),
  }),
  tokens: z.array(z.object({ address: Address, symbol: z.string(), decimals: z.number(), name: z.string() })),
});
```

The mainnet profile ships with these addresses, checked onchain on 2026-12-03 (all have code):

| Contract | Address |
|---|---|
| Universal Router 2.1.2 | `0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85` |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` |
| v3 Factory | `0x1F98431c8aD98523631AE4a59f267346ea31F984` |
| v3 QuoterV2 | `0x61fFE014bA17989E743c5F6cB21bF9697530B21e` |
| v3 NonfungiblePositionManager | `0xC36442b4a4522E871399CD717aBDD847Ab11FE88` |
| v4 PoolManager | `0x000000000004444c5dc75cB358380D2e3dE08A90` |
| v4 Quoter | `0x52F0E24D1c21C8A0cB1e5a5dD6198556BD9E1203` |
| v4 StateView | `0x7fFE42C4a5DEeA5b0feC41C94C136Cf115597227` |
| v4 PositionManager | `0xbD216513d74C8cf14cf4747E6AaA6420FF64ee9e` |
| Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` |
| WETH | `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` |

Tokens: ETH, WETH, USDC `0xA0b8…eB48`, USDT `0xdAC1…1ec7`, DAI `0x6B17…1d0F`, WBTC `0x2260…C599`, UNI, LINK, wstETH and AAVE.

**Activating a profile.**
1. Read `rpcSecret` from the vault.
2. Call `eth_chainId` on the RPC and compare it with the profile. On a mismatch, refuse with `ChainIdMismatch` (Req 2.3).
3. Pair the profile with the active Keystore under the fork rule (Decision 13).

Adding a chain means adding a JSON file plus its RPC secret (Req 2.2). A Tool that needs a missing address returns `UnavailableOnChain` (Req 2.5).

### Uniswap integration (`packages/uniswap`)

This package is the surface the README points to for the Uniswap track (Req 20.2).

```ts
// trading-api.ts — base https://trade-api.gateway.uniswap.org/v1
// headers: x-api-key, content-type/accept: application/json, x-universal-router-version: 2.1.2
export interface TradingApi {
  checkApproval(i: { walletAddress: Address; token: Address; amount: bigint; chainId: number }):
    Promise<{ approval: TxRequest | null; cancel: TxRequest | null }>;
  quote(i: { type: "EXACT_INPUT" | "EXACT_OUTPUT"; amount: bigint; tokenIn: Address; tokenOut: Address;
             chainId: number; swapper: Address; slippageBps: number }):
    Promise<ClassicQuote>; // sends protocols ["V2","V3","V4"], routingPreference "BEST_PRICE",
                           // generatePermitAsTransaction true, permitAmount "EXACT";
                           // throws NonClassicRouting if routing !== "CLASSIC",
                           // throws TypedDataRequired if permitData !== null
  swap(i: { quote: ClassicQuote }): Promise<TxRequest>; // refreshGasPrice true; the API ignores a deadline
                                                         // and encodes about 30 minutes ahead
}
export interface ClassicQuote {
  requestId: string; routing: "CLASSIC"; tradeType: "EXACT_INPUT" | "EXACT_OUTPUT";
  tokenIn: Address; tokenOut: Address; amountIn: bigint; amountOut: bigint;
  minimumOut: bigint; maximumIn: bigint; recipient: Address | null;
  priceImpactPct: number | null; gasFeeUsd: string | null; routeString: string | null;
  permitTransaction: TxRequest | null; blockNumber: bigint | null; raw: unknown;
}

// onchain.ts
export function findV3Pools(c: Client, p: ChainProfile, a: Address, b: Address): Promise<V3Pool[]>; // fee tiers 100/500/3000/10000, with liquidity()
export function spotPrice(c: Client, pool: V3Pool, base: Address, blockNumber?: bigint): Promise<Price>;
export function usdPrice(c: Client, p: ChainProfile, token: Address, o?: { blockNumber?: bigint }): Promise<Price | null>;
  // direct pool to referenceStable, else via wrappedNative; deepest pool by liquidity

// direct.ts — quotes and swaps without the Trading API (Req 10.4, 11.7–11.9)
export interface DirectQuote {
  source: "direct"; tradeType: "EXACT_INPUT" | "EXACT_OUTPUT";
  tokenIn: Address; tokenOut: Address; amountIn: bigint; amountOut: bigint;
  minimumOut: bigint; maximumIn: bigint;
  hops: { pool: Address; fee: number; tokenIn: Address; tokenOut: Address }[];
  routeString: string; // in the Trading API's format, e.g. "[v3] 100.00% = [0.05%] 0xPool"
  gasEstimate: bigint; blockNumber: bigint;
}
export function quoteDirect(c: Client, p: ChainProfile, i: QuoteInput): Promise<DirectQuote>;
  // QuoterV2 quoteExactInput / quoteExactOutput for every candidate path in one Multicall3
  // aggregate3 call: each v3 pool of the pair, and the two deepest pools of each leg through the
  // wrapped native token; partly filled exact-input routes are dropped
export function directApprovals(c: Client, p: ChainProfile,
  i: { account: Address; token: Address; amount: bigint; deadline: bigint; now: bigint }): Promise<TxRequest[]>;
  // reads the ERC-20 allowance to Permit2 and the Permit2 allowance to the router
export function buildDirectSwap(p: ChainProfile, q: DirectQuote,
  i: { account: Address; deadline: bigint }): TxRequest; // one Universal Router execute

// decode.ts
export type DecodedStep =
  | { kind: "erc20Approve"; token: Address; spender: Address; amount: bigint }
  | { kind: "permit2Approve"; token: Address; spender: Address; amount: bigint; expiration: number }
  | { kind: "routerExecute"; router: Address; commands: Hex; deadline: bigint; value: bigint }
  | { kind: "wrap" | "unwrap"; amount: bigint }
  | { kind: "nativeTransfer"; to: Address; amount: bigint }               // empty calldata with value
  | { kind: "erc20Transfer"; token: Address; to: Address; amount: bigint }
  | { kind: "contractCall"; to: Address; selector: Hex; signature: string | null;
      args: string[] | null; value: bigint };                          // only for a contract call action
export function decodeStep(p: ChainProfile, tx: TxRequest): DecodedStep; // throws UnknownCall
export function decodeContractCall(tx: TxRequest, signature: string | null): DecodedStep;
```

A contract call is decoded with `decodeContractCall`, from the signature stored with the action, and never with `decodeStep`. When a signature is given, the calldata must be its canonical encoding.

**Building a swap** (`prepare_swap`):
1. Resolve both tokens and convert the amount to base units. Native ETH is `0x0000000000000000000000000000000000000000` for the Trading API.
2. For ERC-20 input, call `checkApproval`. It may return:
   - a `cancel` step, which resets the allowance to zero first (tokens like USDT need this);
   - an `approval` step, which approves Permit2.
3. Call `quote`, with slippage set to the lower of the user's request and the Policy maximum.
4. Call `swap`. The Trading API ignores a requested deadline, so decode the router deadline from the calldata and set the action's `expiresAt` to the earlier of 10 minutes and that deadline.
5. Check the swap transaction: `to` is the profile's router, `from` is the account, and `chainId` is the profile's.
6. Build the steps in order: `cancel?`, `approval?`, `permitTransaction?`, `swap`.
7. Simulate the steps as a bundle and store the Pending Action.

**Building a swap without a key** (the direct route, Req 11.7). The Trading API is used when a key is set, the profile's `uniswap.tradingApi` is true and the profile is not a fork; otherwise the Daemon routes the swap itself. A fork always uses the direct route because the Trading API routes against live mainnet, and a fork drifts from mainnet as soon as anything trades on it: a route through a pool whose state has changed, or a hooked pool that depends on time, can revert on the fork though it would fill on mainnet.
1. Resolve the tokens and the slippage as above. Native ETH swaps through the wrapped native token.
2. `quoteDirect` picks the path with the most output (exact input) or the least input (exact output). QuoterV2 does not revert when an exact-input swap runs out of liquidity; it quotes the part that fills, and a minimum set from that part would let the swap leave the rest unswapped. So a route where any hop's price ends at the swap's price limit (TickMath's bound, one step in) is dropped. The quoter calls go to Multicall3's `aggregate3` in one `eth_call`, not through viem's multicall, which reads some RPC errors as reverts. If every path reverts, no v3 route can fill the amount (`UnavailableOnChain`). If the call itself fails, the error says the RPC did not answer (`UpstreamError`) and leaves out the RPC's own error text, which can carry its URL. A fork profile's RPC timeout is 60 seconds instead of 10, since a fresh fork loads the state a large quote touches from its upstream. `minimumOut` is `amountOut × (1 − slippage)`, rounded up; `maximumIn` is `amountIn × (1 + slippage)`, rounded down.
3. Quote the chosen path again at a thousandth of the amount, in the same block. Both quotes pay the same fees, so the difference between their rates is how far the swap moves the price (`priceImpactPct`). More than `MAX_PRICE_IMPACT_PCT` (5%) refuses the quote: the pools are too thin for the amount (Req 11.8). The figure is shown on the quote and the card. A swap too small for its probe to measure (under 10,000 base units on either side) has no figure and is not refused. This replaces a comparison of both sides at a 30-minute TWAP, which read a pool an attacker could fake and refused good quotes when the market moved fast.
4. For ERC-20 input, `directApprovals` returns, as needed:
   - `approve(Permit2, 0)` when an allowance is set but too small, for tokens like USDT that refuse to change a non-zero allowance;
   - `approve(Permit2, max)`, as the Trading API's `check_approval` does;
   - `Permit2.approve(token, router, amount, now + 30 days)` for exactly the amount the swap may take, when the current Permit2 allowance is smaller or expires before the router deadline.
5. `buildDirectSwap` encodes one `execute(commands, inputs, deadline)` with a deadline 30 minutes ahead. Recipients use the router's `MSG_SENDER` (1) and `ADDRESS_THIS` (2) constants:

   | Swap | Commands | Value |
   |---|---|---|
   | ERC-20 → ERC-20, exact in | `V3_SWAP_EXACT_IN(MSG_SENDER, amountIn, minimumOut, path, payerIsUser)` | 0 |
   | ETH → ERC-20, exact in | `WRAP_ETH(ADDRESS_THIS, amountIn)`, `V3_SWAP_EXACT_IN(MSG_SENDER, …, router pays)`, `UNWRAP_WETH(MSG_SENDER, 0)` to return any WETH left | amountIn |
   | ERC-20 → ETH, exact in | `V3_SWAP_EXACT_IN(ADDRESS_THIS, …, payerIsUser)`, `UNWRAP_WETH(MSG_SENDER, minimumOut)` | 0 |
   | ERC-20 → ERC-20, exact out | `V3_SWAP_EXACT_OUT(MSG_SENDER, amountOut, maximumIn, reversed path, payerIsUser)` | 0 |
   | ETH → ERC-20, exact out | `WRAP_ETH(ADDRESS_THIS, maximumIn)`, `V3_SWAP_EXACT_OUT(MSG_SENDER, …, router pays)`, `UNWRAP_WETH(MSG_SENDER, 0)` to refund what was not used | maximumIn |
   | ERC-20 → ETH, exact out | `V3_SWAP_EXACT_OUT(ADDRESS_THIS, …, payerIsUser)`, `UNWRAP_WETH(MSG_SENDER, amountOut)` | 0 |

   An ERC-20 → ERC-20 exact-input swap routed through WETH also ends with `UNWRAP_WETH(MSG_SENDER, 0)`. The router's v3 exact-input swap does not require the whole input to be used, so a hop that fills only partly (within the slippage allowed) would otherwise leave WETH in the router, where anyone could take it. The quote already drops partly filled routes (step 2); this covers a pool that changes before the swap lands.

   Since Universal Router 2.1, each v3 swap input also ends with `uint256[] minHopPriceX36`, per-hop price floors. It is sent empty, as the Trading API sends it; the swap's own limit and the simulation bound the result. A unit test checks the layout against a recorded Trading API swap.

6. From here the steps go through the same checks as a Trading API swap: target, sender and chain, decoding, bundle simulation and the Policy. The Pending Action's summary carries `source: "direct"`, and its route string names the pools.

### Liquidity positions (`packages/uniswap/src/liquidity.ts`, `positions.ts`; Req 24)

The Daemon builds every liquidity transaction itself. The Uniswap Trading API's LP endpoints are not used: they index positions offchain, so they cannot see a position minted on a local fork, and the Daemon would still have to decode and check what they return.

```ts
// liquidity.ts — exact ports of v3-core TickMath and v3-periphery LiquidityAmounts (bigint)
export function sqrtRatioAtTick(tick: number): bigint;
export function tickAtSqrtRatio(sqrtPriceX96: bigint): number;
export function nearestUsableTick(tick: number, spacing: number): number;
export function amountsForLiquidity(sqrtP: bigint, sqrtA: bigint, sqrtB: bigint, L: bigint): { amount0: bigint; amount1: bigint };
export function liquidityForAmounts(sqrtP: bigint, sqrtA: bigint, sqrtB: bigint, a0: bigint, a1: bigint): bigint;
export function feesOwed(growthNow: bigint, growthLast: bigint, L: bigint): bigint; // wrapping uint256, >> 128

// positions.ts
export interface PoolKey { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
export function v4PoolId(key: PoolKey): Hex;                // keccak256(abi.encode(key))
export function findV4Pools(c, p, a: Address, b: Address): Promise<V4Pool[]>;
  // hookless keys at (100, 1), (500, 10), (3000, 60), (10000, 200); StateView getSlot0 and getLiquidity
export interface Position {
  version: "v3" | "v4"; tokenId: bigint; pool: Address | Hex; token0: Address; token1: Address;
  decimals0: number; decimals1: number; fee: number; tickSpacing: number; hooks: Address | null;
  tickLower: number; tickUpper: number; liquidity: bigint; sqrtPriceX96: bigint; tick: number;
  inRange: boolean; amount0: bigint; amount1: bigint; fees0: bigint; fees1: bigint;
}
export function v3Positions(c, p, owner, o?: { limit?: number }): Promise<{ positions: Position[]; owned: number; closed: number }>;
  // NPM balanceOf + tokenOfOwnerByIndex (newest 50) + positions(); fees from a static collect() as the owner
export function v4Positions(c, p, owner, ids: bigint[]): Promise<{ positions: Position[]; notOwned: bigint[]; closed: number }>;
  // PositionManager ownerOf, getPoolAndPositionInfo, getPositionLiquidity;
  // StateView getSlot0, getPositionInfo(poolId, PositionManager, lower, upper, bytes32(tokenId)), getFeeGrowthInside
```

A position is in range when `tickLower <= tick < tickUpper`, as the pool counts active liquidity. Its amounts are `amountsForLiquidity` at the current price, rounded down. Uncollected fees on v3 come from a static `collect` sent as the owner, which also counts fees the pool has not yet credited to the position. On v4 they are computed from the pool's fee growth inside the range.

v4 `PositionInfo` is packed: the subscriber flag in the low 8 bits, `tickLower` at bit 8, `tickUpper` at bit 32, and the first 25 bytes of the pool ID above them.

**Which v4 positions are listed.** The v4 PositionManager is not enumerable. The Daemon keeps, per profile and account, the IDs of the v4 positions it minted (read from the mint's `Transfer` log) and the IDs the owner saved in the Portfolio page, in the `settings` table under `positions.v4.<profileId>.<account>`. An agent may also pass IDs to `get_positions`; that reads them without saving them. A saved ID the account no longer owns is skipped and reported; reads never change the saved list.

**Valuing positions.** Amounts and fees are valued like holdings, at Uniswap v3 spot prices against the reference stablecoin at the same block. The portfolio total adds the positions' value to the wallet's.

### Liquidity actions (`packages/uniswap/src/lp.ts`, `apps/daemon/src/actions/liquidity.ts`; Req 24.5–24.11)

```ts
// lp.ts — calldata for the two position managers. Every call pays only `recipient`/`owner`.
export function v3MintData(p): Hex;      // NonfungiblePositionManager.mint, value 0 (paid in the wrapped native token)
export function v3IncreaseData(p): Hex;  // increaseLiquidity
export function v3RemoveData(p): Hex;    // collect alone when liquidity is 0, else multicall [decreaseLiquidity, collect]
export function v4MintData(p): { data: Hex; value: bigint };      // modifyLiquidities: MINT_POSITION, SETTLE_PAIR[, SWEEP]
export function v4IncreaseData(p): { data: Hex; value: bigint };  // INCREASE_LIQUIDITY, CLOSE_CURRENCY ×2[, SWEEP]
export function v4RemoveData(p): Hex;    // DECREASE_LIQUIDITY, TAKE_PAIR; liquidity 0 collects fees only
export function v3Approvals(c, p, i): Promise<TxRequest[]>;   // exact ERC-20 approval to the v3 position manager, reset to 0 first if one is set

// liquidity.ts (Daemon)
export type RangeRequest = { min: number; max: number } | { percent: number } | "full";
export function prepareOpen(app, { tokenA, tokenB, version, feePct?, range, amountA?, amountB? }, sessionId);
export function prepareAdd(app, { version, positionId, token, amount }, sessionId);
export function prepareRemove(app, { version, positionId, percent: number | null }, sessionId);  // null: collect only
export function prepareRebalance(app, { version, positionId, range }, sessionId);  // remove all, swap, open; one action
```

**Decoding.** `decodeStep` gives a `liquidity` step for a call to either position manager, and only for these exact shapes. Anything else is a plain contract call, which the liquidity Policy refuses.
- v3: `mint`, `increaseLiquidity`, `collect`, or a `multicall` of `decreaseLiquidity` then `collect` on the same token ID, with no value.
- v4: `modifyLiquidities` with one of three action lists:
  - `MINT_POSITION, SETTLE_PAIR`, plus `SWEEP` of the native asset to the account when paying it;
  - `INCREASE_LIQUIDITY, CLOSE_CURRENCY, CLOSE_CURRENCY`, plus the same `SWEEP`;
  - `DECREASE_LIQUIDITY, TAKE_PAIR`.
- The encoding must be canonical and `hookData` empty.
- The step records the op, the version, the manager, the token ID, the pair, the hooks, the liquidity, every address paid (`recipients`) and the value.

**Sizing a deposit.** The pool is the v3 or hookless v4 pool for the pair at the fee asked. Otherwise it is the v3 pool holding the most of both tokens (`deepestByReserves`, the largest product of its two balances; in-range liquidity is not used, since a narrow position at the current price inflates it cheaply), or the v4 pool with the most liquidity.
- Minimum and maximum prices are prices of `tokenA` in `tokenB`. A percentage is taken either side of the current price. The range is rounded to the pool's tick spacing, and is at least one spacing wide.
- With one amount, the other is what the range needs at the current price.
- On v4 the liquidity is fixed in advance, and a deposit has maximums and no minimums. The maximums are what the liquidity could cost anywhere in the slippage band (`sqrtPriceBounds` and `maxAmountsForLiquidity`).
  - An opening or addition takes the liquidity the amounts buy at the current price, as on v3, so it deposits the amounts given. Its maximums can then be above them.
  - If the account cannot pay those maximums, the liquidity is instead the most the amounts afford anywhere in the band, which keeps the maximums within the amounts given.
  - A rebalance always sizes the second way, because it can spend only what the removal and the swap pay.
  - The Autopilot deposit limit values a deposit at its maximums, so the band's headroom counts too.
- On v3, the desired amounts are the given ones. The minimums are what the deposit takes at the edges of the band (`minAmountsForDesired`).
- A withdrawal's minimums are `minAmountsForLiquidity` at the edges of the band.
- The balance is checked first. Too little WETH for a v3 deposit suggests `prepare_wrap`.

**The market check** (`checkMarket`). A deposit is traded against at the pool's price, so a pool that is stale or pushed off price would sell the deposit at the wrong price as soon as arbitrage reaches it. Slippage cannot catch this: it bounds how far the price moves after it is read, not whether it was right.
- Before opening or adding, the pair is quoted both ways for the deposit's whole value, from the source a swap would use (`marketQuote`: the Trading API on mainnet with a key, the direct route otherwise and always on a fork).
- The market price is the middle (geometric mean) of the price selling token0 fetches and the price buying it costs.
- The pool's price must be within the pool's fee plus the Policy's maximum slippage of it. A pool sits off the market by about its fee before arbitrage pays, and a deposit may be off by no more than a swap may slip.
- Otherwise, or when the pair cannot be quoted, the request is refused with both prices. The card shows the market price, the band and who quoted it.
- **Why the middle.** Requiring the pool between the two quotes fails whenever a thin pool lags the market: it offers a better price one way for a small amount, and the quotes cross. A pushed pool pulls one quote with it, so the middle moves half as far as the pool, and a push of up to twice the tolerance can pass. The Autopilot deposit limit bounds what that can cost. Quoting the whole value means a push must hold at least that much to carry the quote.
- **A pool pushed far enough** to fill one quote for the deposit's whole value at its own price drags the middle with it, so every pool for the pair, the honest ones too, is refused until arbitrage closes the gap. This fails safe. On a fork nothing arbitrages, so the fork test checks the deep pool before pushing the thin one.
- **One pool, no independent price.** When a pair trades in one pool only, both quotes come from that pool, so the check cannot tell whether it is on price; slippage and the deposit limit are then the only bounds.
- `check_pool` runs the same check for a pool and a deposit size without preparing anything, so the agent can pick a fee tier or explain a refusal before proposing.
- A price moved after preparing is bounded by the slippage band, as before.
- The card also shows the deposit's share of the pool's liquidity at the current price.

**Pool activity.** `find_pools` and `check_pool` report each pool's swaps over about the last day (`actions/activity.ts` over `packages/uniswap/src/activity.ts`), so the agent can compare pools by trading and estimate what a deposit would earn.

- The window is the blocks of about 24 hours up to the latest, from the chain's recent block times; the result gives the hours its blocks' timestamps actually span.
- A v3 pool's swaps are its own `Swap` events. A v4 pool's are the PoolManager's `Swap` events filtered by the pool ID, since every v4 pool shares one contract. Logs are read in pages of 2,000 blocks, halving a page when the provider refuses, and pools are read one at a time: the client batches concurrent requests, and pages from busy pools read together can pass viem's response size limit. A fork serves its upstream's logs for blocks before the fork.
- Volume adds every swap's amount of one token, either way, valued at that token's spot USD price, the reference stablecoin's side when the pool holds it. Fees weight each swap's amount by its fee: the pool's fee on v3, the fee in the event on v4.
- Liquidity providers keep less than traders pay when a protocol fee is on. On v3 the protocol takes `1/feeProtocol` of the input token's fee, read from the pool's `slot0`. On v4 the event's fee includes the protocol fee, charged on top of the pool's LP fee, so providers keep the LP fee.
- Each pool's swaps are kept for 10 minutes. A pool whose logs cannot be read gets `last24h: null`.
- `check_pool` values the deposit's expected amounts at spot prices and estimates its fees a day as its share of the pool's in-range liquidity times the LP fees over the window, scaled to 24 hours, with the yearly rate on its value. This assumes the price stays in range and the pool trades and holds liquidity as it did. It is reported for comparison only, and no check or signature depends on it.

**Positions changed.** `ownedPosition` refuses a position the account does not own, a closed one, and a v4 position in a pool with hooks. Removing 100% leaves an empty position, which then counts as closed.

**Approvals.** A v3 deposit approves the v3 position manager for exactly the desired amount of each token. A v4 deposit uses the swap's Permit2 path with the v4 PositionManager as the Permit2 spender. The native asset needs none. The simulation's expected spenders follow the action: the v3 position manager for an ERC-20 approval in a v3 action, and the v4 PositionManager for a Permit2 approval in a v4 action. A rebalance that swaps also expects Permit2 for an ERC-20 approval and the pinned router for a Permit2 approval.

**Minted IDs.** After a v4 mint confirms, `execute` reads the PositionManager's `Transfer(0, account, id)` log and saves the ID under `positions.v4.<profileId>.<account>`. A rebalance's new v4 position is saved the same way.

**Rebalancing** (`prepareRebalance`, Req 24.10). One action moves a position to a new range in the same pool. Its steps:
1. Remove all of the position's liquidity and collect its fees, with the removal's usual minimums.
2. Swap toward the ratio the new range needs at the current price, through the direct route, with its approvals. The swap is left out when it would move less than 0.1% of the position's value.
3. Open the new range, with its approvals.

How it is sized:
- **The swap.** The position's value at the current price, fees included, is split into the new range's ratio, and the excess token is sold. The direct route builds the calldata here. The Trading API would quote a swap from funds the account holds now, which these are not yet. The swap is refused above the direct route's 5% price-impact limit.
- **The new position.** It is sized from what the removal pays at the current price, less a hundredth of a percent for rounding, plus the swap's minimum output. When the swap runs through the same pool, the new position is sized at the price the quoter says the swap leaves (`sqrtPriceX96AfterList`), and the market check runs at that price, so a swap that pushes the pool off the market refuses the rebalance.
- **Why not only the minimums.** Sizing from the removal's minimums would be certain, but for a narrow range a 0.5% slippage band moves each token's minimum by about a tenth, which would leave that much of the position idle. Requiring no net outflow would also refuse a rebalance whenever the price moved between preparing and signing. Instead, the new position may take each token up to its maximum, as an open may. Steps are sent one at a time, so if the price moves before the last step, part of the deposit comes from the account's balance, or the mint reverts and the funds stay in the account.

**What the Policy checks** (`checkRebalance`):
- The first step is the removal of this position, and the last opens a position in the same pool, on the profile's manager. At most one `routerExecute` sits between, on the pinned router, and only when the intent declares a swap of one of the pair's tokens for the other.
- Approvals are for the pair's tokens only. A Permit2 allowance to the router is for the swap's input, no more than its amount. Deposit approvals are bounded by the new position's maximums.
- Every address paid is the account, and the account owns the position.
- `SimResult.stepDeltas` gives each step's own balance changes. The swap step must pay the account at least its minimum output (as `checkSwap` requires of a swap), and spend nothing but its input, no more than its amount. Without this, net changes could hide a swap that paid someone else out of the withdrawn funds.
- Outflows are allowed up to the new position's maximums. Nothing counts toward the caps. The new position counts toward the Autopilot deposit limit, valued at its maximums.

### Simulation (`apps/daemon/src/actions/simulate.ts`)

```ts
export interface SimResult {
  ok: boolean; blockNumber: bigint; gasUsed: bigint[];
  deltas: Record<Address /*token or 0x0 for ETH*/, bigint>;   // net change for the account, gas excluded
  stepDeltas: Record<Address, bigint>[];                       // the same, for each step alone
  foreignApprovals: { token: Address; spender: Address }[];    // Approval logs from the account to unexpected spenders
  nftTransfers: { contract: Address; tokenId: bigint; direction: "in" | "out" }[];  // ERC-721 Transfer logs
  revertReason?: string;
}
export function simulateBundle(c: Client, from: Address, steps: TxRequest[]): Promise<SimResult>;
// eth_simulateV1 with one blockStateCall containing all steps in order, traceTransfers: true,
// validation: false; deltas from ERC-20 Transfer logs and the synthetic ETH transfer logs.
```

**Approvals the simulation reports.** These are ERC-20 `Approval` and Permit2 `Approval` logs from the account, and `ApprovalForAll(account, operator, true)`. An approval of zero is a revoke and is never foreign. The expected spenders are Permit2 for an ERC-20 approval and the pinned router for a Permit2 approval; a liquidity action expects its position manager instead (see Liquidity actions). Any other spender, and any NFT operator approval, is listed in `foreignApprovals`.

### Policy engine (`packages/policy`, pure, no I/O)

```ts
export interface Policy {
  version: 1;
  approvalMode: "ask" | "autopilot";
  paused: boolean;
  allowedChains: string[];                         // profile ids
  allowedTokens: Record<string, Address[]>;        // per profile id
  allowedContracts: Record<string, Address[]>;     // defaults: router, Permit2, wrappedNative, position managers
  perTxCapUsd: number;
  dailyCapUsd: number;
  autopilotDepositDailyUsd: number;                // liquidity deposits Autopilot may sign a day; default 1000
  maxSlippageBps: number;
  autoLockMinutes: number | null;
  recipients: { address: Address; label: string }[];  // the Address Book; [] when unset
}
export type Intent =                                // what the action claims to do, from its summary
  | { kind: "swap"; tokenIn: Address; tokenOut: Address; quotedOut: bigint }
  | { kind: "wrap" | "unwrap"; amount: bigint }
  | { kind: "send"; token: Address; recipient: Address; amount: bigint }
  | { kind: "call"; target: Address; value: bigint }
  | { kind: "revoke"; token: Address; spender: Address; via: "erc20" | "permit2" }
  | { kind: "liquidity"; op: "open" | "add" | "remove" | "collect" | "rebalance"; version: "v3" | "v4"; manager: Address;
      tokenId: bigint | null; token0: Address; token1: Address; amount0Max: bigint; amount1Max: bigint;
      swap?: { tokenIn: Address; tokenOut: Address; amountIn: bigint; quotedOut: bigint } | null };  // a rebalance's swap
export interface PolicyStep { to: Address; decoded: DecodedStep }  // the transaction's real target, checked against its kind
export interface PolicyInput {
  policy: Policy; profile: ChainProfile; account: Address; now: number;
  action: { steps: PolicyStep[]; intent: Intent; expiresAt: number };
  sim: SimResult;
  outflowUsd: number | null;                       // value counted toward the caps, by quote; null → not quotable
  spentLast24hUsd: number;
  depositUsd?: number | null;                      // a liquidity deposit's quoted value; missing or null → unvalued
  depositedLast24hUsd?: number;                    // deposits submitted in the last 24 hours
  positionOwner?: Address | null;                  // ownerOf(tokenId) for a liquidity action; null → unreadable
}
export type Violation =
  | "chainNotAllowed" | "contractNotAllowed" | "unexpectedCall" | "tokenNotAllowed" | "unexpectedSpender"
  | "simulationFailed" | "unexpectedOutflow" | "outputBelowMinimum" | "perTxCapExceeded"
  | "dailyCapExceeded" | "depositLimitExceeded" | "valuationUnavailable" | "expired" | "foreignApproval"
  | "unexpectedRecipient" | "recipientNotSaved" | "ownerApprovalOnly";
export interface PolicyAdditions { chains: string[]; contracts: Address[]; tokens: Address[]; recipients: Address[] }
export function evaluate(i: PolicyInput): { ok: boolean; violations: Violation[]; additions: PolicyAdditions };
export function isTightening(prev: Policy, next: Policy): boolean;
```

**What `evaluate` checks:**
- the profile is allowed;
- every step targets the contract its decoded kind belongs to (the token for `erc20Approve`, Permit2, the pinned router, or the wrapped native token);
- every step's target is in `allowedContracts`, or is the input token for an approval step;
- `erc20Approve.spender` is Permit2 and `permit2Approve.spender` is the router, both for `tokenIn` only;
- the tokens on both sides are allowed;
- the simulation succeeded;
- the only negative deltas are `tokenIn`, plus ETH when `tokenIn` is ETH;
- the `tokenOut` delta is at least `quotedOut × (1 − maxSlippageBps)`;
- the outflow's quoted value is within `perTxCapUsd`, and `spentLast24hUsd + outflow` is within `dailyCapUsd`;
- the action has not expired;
- `foreignApprovals` is empty.

**By kind.** The checks above are for a swap. Each kind's steps must match its intent exactly:

| Kind | Steps | Outflow allowed | Counted toward caps |
|---|---|---|---|
| swap | as above | `tokenIn` | `tokenIn`, quoted |
| wrap, unwrap | one `wrap` or `unwrap` of `amount` on the wrapped native token | the native asset or the wrapped token, up to `amount` | nothing |
| send | one `nativeTransfer` to `recipient`, or one `erc20Transfer` of `token` to `recipient`, for `amount` | `token`, up to `amount` | `amount`, quoted |
| call | one `contractCall` to `target` carrying `value` | any token | every outflow, quoted; unvalued if any outflow cannot be quoted |
| revoke | one `erc20Approve(spender, 0)` on `token`, or one `permit2Approve(token, spender, 0, …)` | none | nothing |
| liquidity | approvals of the pair's tokens to the expected spender (open and add only), then one `liquidity` step on the profile's position manager for `version` | open, add: `token0` up to `amount0Max`, `token1` up to `amount1Max`; remove, collect: none | nothing |
| liquidity, rebalance | the removal of `tokenId`; at most one `routerExecute` on the pinned router with its approvals; deposit approvals; the new position (see Rebalancing) | `token0` up to `amount0Max`, `token1` up to `amount1Max`; the swap step alone: its input up to `amountIn` | nothing |

- A step that does not match its intent's target, token or amount gives `unexpectedCall`. A transfer to anyone but `recipient` gives `unexpectedRecipient`. Both are safety violations.
- `contractNotAllowed` means only that a contract the steps rightly call is not in `allowedContracts`. Like `chainNotAllowed`, `tokenNotAllowed` and `recipientNotSaved`, it is the owner's own setting, so it is not a safety violation. `additions` names what each of these needs (see Approve once or always).
- A send's token must be allowed. A send to an address that is not in the Address Book gives `recipientNotSaved`.
- A revoke's token must be allowed too, or it gives `tokenNotAllowed` and waits for the owner. A revoke counts nothing toward the caps, and gas is not capped, so this keeps Autopilot from signing calls to a contract an agent chose.
- A call always gives `ownerApprovalOnly`, so Autopilot never signs one. Its target need not be in `allowedContracts`, since the owner approves it by hand. A call that grants an approval is still blocked by `foreignApproval`.
- What the owner approves for a call is its simulated balance changes. Before signing, `worseThanApproved` compares the fresh simulation with the approved one: no token may leave in a larger amount, or arrive in a smaller one, beyond the Policy's maximum slippage, and no NFT may leave that was not shown. Otherwise the call is refused and must be prepared again.
- A send or call target need not be in `allowedContracts`. Tokens are governed by `allowedTokens`.
- A liquidity action's manager must be the profile's position manager for its version and be in `allowedContracts`. Its one `liquidity` step must match the intent's op, token ID and pair, with no hooks. An ERC-20 approval may go only to the v3 position manager or to Permit2, and a Permit2 approval only to the v4 PositionManager, each for one of the pair's tokens and only when opening or adding. Anything else gives `unexpectedCall` or `unexpectedSpender`.
- Every address a liquidity step pays must be the account, and for an existing position `positionOwner` must be the account; otherwise `unexpectedRecipient`. Anyone may add to a v3 position, so this keeps an agent from depositing into someone else's. The owner is read again in the check before signing, and a failed read counts as another owner.
- Both tokens of a liquidity action must be allowed. It counts nothing toward the caps, because the liquidity stays the account's; Autopilot may sign it within the rest of the Policy.
- An ERC-20 approval to the v3 position manager, and a Permit2 approval to the v4 PositionManager, may each cover at most the deposit's maximum of that token (or reset to zero). The ETH a liquidity step sends may be at most the deposit's native maximum, and nothing when removing or collecting. Otherwise `unexpectedCall`. The ERC-20 approval to Permit2 itself stays unlimited, as for swaps.
- **The Autopilot deposit limit.** A deposit is not spending, but one into a pool priced wrongly loses part of its value to arbitrage, and Autopilot could repeat it. So `depositUsd + depositedLast24hUsd` above `autopilotDepositDailyUsd` gives `depositLimitExceeded`, and an unvalued deposit `valuationUnavailable`. Neither is a safety violation, so the deposit waits for the owner, who may approve it. Removing and collecting are never limited.
  - `depositUsd` is the value of the deposit's maximum amounts, each quoted into the reference stablecoin from the source a swap would use (`depositValueUsd`), as the caps value outflows.
  - Each deposit's value is logged with its last submitted step, and `depositedSince` adds them up. Every deposit counts, the owner's too, as for spending, so the limit errs toward asking.

**Known limits of the wallet tools.**
- Gas is not capped or counted toward the caps. Autopilot signs only sends, wraps, unwraps and revokes of allowed tokens and recipients, so an agent cannot point it at a contract of its choosing.
- Some tokens emit `Approval(owner, spender, remaining)` when a `transferFrom` spends an allowance. A contract call that spends an existing allowance of such a token is refused as `foreignApproval`. This fails safe.
- Approvals other than ERC-20, Permit2, ERC-721 and `ApprovalForAll` (ERC-6909 operators, credit delegation, protocol-specific authorizations) are not recognized. They show only if the call's arguments make them visible.
- The Address Book applies on every chain. An address saved for one chain is a saved recipient on all of them.
- A send's card shows the Address Book label from when it was prepared. If the owner removes the entry meanwhile, the re-check before signing adds `recipientNotSaved`, so Autopilot will not sign it, but the card still shows the old label.

**Gates by mode.** In Ask mode the owner sees every violation, and violations of the safety checks block approval:
- `unexpectedCall`
- `unexpectedSpender`
- `simulationFailed`
- `unexpectedOutflow`
- `expired`
- `foreignApproval`
- `unexpectedRecipient`

In Autopilot, any violation falls back to Ask (Req 12.3).

**Approve once or always (Req 12.7).** An action whose only blockers are the owner's own lists waits for the owner instead of being refused. Its card (`ApprovalCard`) names what the Policy leaves out, from `additions`, and offers two buttons:
- **Approve once** approves it as any other action, and leaves the Policy unchanged.
- **Always allow** asks for the password and calls the approve route with `remember: true`. A new recipient also needs a name for the Address Book.
  - The daemon checks the password, or unlocks with it for this one signature, and reads the action again.
  - It then adds the action's `additions` to the current Policy with `withAdditions`, records a `policy.change` with the action's ID, and approves.
  - Nothing is added if the password is wrong or the action is no longer waiting. A cap or a deposit limit is a number rather than a list, so an action over one is approved once; the limit itself is changed in Settings.
- The agent's view of a waiting action carries `notInPolicy`, so it can tell the user what the wait is for. A contract the chain profile names carries its name, such as "Uniswap v4 PositionManager", and one of the profile's own tokens its symbol. Another token's symbol is left out, because any contract can call itself anything. The agent cannot approve or add anything itself.
- Once an action is decided, its card still lists the violations it had but no longer offers to approve it.

**Tighten or loosen.** `isTightening(prev, next)` is true only when every field of `next` is no more permissive than in `prev`:
- `ask` is tighter than `autopilot`;
- paused is tighter than unpaused;
- a subset is tighter than a superset;
- a lower cap or slippage is tighter than a higher one;
- a shorter auto-lock, or turning auto-lock on, is tighter than a longer one or none;
- an Address Book that is a subset of the old one is tighter. An entry is its address and label together, so renaming one counts as adding one.

Any other change counts as loosening and requires the password (Req 13.2, 13.3).

`PUT /api/owner/policy` never changes `paused`: it keeps the current value, since pause and resume have their own routes and resume asks for the password. Otherwise a page loaded before an agent paused Autopilot would resume it when saving another change. A policy that changes while a loosening's password is being checked is refused, not overwritten.

### Pending Actions and signing (`apps/daemon/src/actions`)

```ts
export interface PendingAction {
  id: string;                          // "pa_" + 12 base32 chars
  sessionId: string; profileId: string; account: Address;
  kind: "swap" | "wrap" | "unwrap" | "send" | "call" | "revoke";
  summary: SwapSummary | WrapSummary | SendSummary | CallSummary | RevokeSummary;  // one per kind
  tokens: Record<Address, { symbol: string; decimals: number }>;  // every token the card names
  steps: TxRequest[]; decoded: DecodedStep[];
  quote: { requestId: string; amountOut: bigint } | null;
  sim: SimResult; policy: { ok: boolean; violations: Violation[] };
  status: "prepared" | "awaiting_approval" | "approved" | "auto_approved" | "signing" | "submitted"
        | "confirmed" | "failed" | "rejected" | "expired" | "refused_by_policy";
  createdAt: number; expiresAt: number; // default 10 minutes, never past the router deadline
  txHashes: Hex[];
}
```

**Sign pipeline** (`execute(id)`). Only the approve route and the Autopilot runner can call it:
1. Load the action from the store. Never take it from caller input.
2. Check the action has not expired, the wallet is unlocked, the profile and Keystore pair under the fork rule, and the signing key is the action's account.
   - An approval in progress blocks a second approval of the same action, since checking the password takes time.
   - The action is read again after the password check, so one rejected or expired meanwhile is not approved.
3. Re-decode the steps, re-simulate the remaining steps at `latest`, and re-evaluate the Policy. On failure, set `refused_by_policy` and record the violations.
4. For each step:
   - fill the nonce, the EIP-1559 fees and the gas limit (estimate × 1.2);
   - sign with the in-memory account and `sendRawTransaction`;
   - wait for the receipt (with a timeout);
   - record the transaction hash and an explorer link.
5. When the last step is mined successfully, mark the action `confirmed`. A revert or timeout marks it `failed` (Req 12.4–12.6, 16.1–16.2).

### Tools (`apps/daemon/src/mcp`)

There is one registry. Each Tool has a zod input schema, a tier, and a handler that returns `{ text, data }`:
- `text` is a short JSON summary for the model;
- `data` is stored as the Tool record that the UI renders.

The MCP server registers only the `read`, `prepare` and `tighten` tiers.

| Tool | Tier | Input | Output (data) | Req |
|---|---|---|---|---|
| `get_status` | read | – | lock and pause state, mode, active profile and account, Policy summary | 13 |
| `list_chains` | read | – | profiles with `fork` flag | 2 |
| `get_portfolio` | read | `{ chain? }` | balances, spot USD, total, block, price source, the assets counted (`tracked`) | 10.1–10.2 |
| `find_token` | read | `{ query, chain? }` | matches from profile tokens, or `symbol()` and `decimals()` for an address | 10.5 |
| `find_pools` | read | `{ tokenA, tokenB, chain? }` | v3 pools with fee and liquidity; v4 pools without hooks with fee, tick spacing, liquidity and pool ID; each with its last day of swaps, volume, fees and LP fees in USD | 10.5, 24.3, 24.13 |
| `get_quote` | read | `{ tokenIn, tokenOut, amount, side }` | quote summary with its source: the Trading API, or the direct route without a key or on a fork | 10.3–10.4, 11.9 |
| `get_price_history` | read | `{ base, quote?, window: "1h"\|"24h"\|"7d"\|"30d" }` | 48 samples `{ block, timestamp, price }`, pool, source | 10.6 |
| `get_positions` | read | `{ chain?, v4Ids? }` | v3 and v4 positions: pair, fee, price range, in range or not, amounts, uncollected fees, USD value, block; closed positions counted | 10.7, 24.1–24.2 |
| `check_pool` | read | as `prepare_open_position`, with `range` optional (5% either side) | the pool and its price, the market price and band for the deposit's value and who quoted it, whether the pool is within it, the v3 pool's reserves, its liquidity, its last day of swaps, volume, fees and LP fees in USD, and the deposit's range, amounts, USD value, share of the pool and estimated fees a day and yearly rate; nothing is prepared | 24.7, 24.13 |
| `show_chart` | read | `{ kind: "allocation"\|"price_history"\|"quote_breakdown"\|"position_range", params }` | ChartSpec computed by the Daemon | 15 |
| `get_pending_action` | read | `{ id }` | status, summary, violations, tx hashes | 11, 12 |
| `list_activity` | read | `{ limit? }` | recent entries | 16 |
| `prepare_swap` | prepare | `{ tokenIn, tokenOut, amount, side, slippageBps? }` | Pending Action id and summary | 11.1–11.6 |
| `get_balance` | read | `{ address?, token? }` | native or token balance of any address or ENS name; with no token, the native asset and every profile token held | 23.1 |
| `read_contract` | read | `{ address, signature, args? }` | the decoded return values of a view call, like `cast call` | 23.1 |
| `get_transaction` | read | `{ hash }` | status, from, to, value, fee, block, selector, and the ERC-20 transfers in its logs | 23.1 |
| `resolve_name` | read | `{ query }` | an ENS name's address, or an address's primary name | 23.1 |
| `get_allowances` | read | `{ spender? }` | non-zero ERC-20 and Permit2 allowances of the profile's tokens to the router, Permit2, the position managers, or the given spender | 23.1 |
| `prepare_send` | prepare | `{ token, to, amount }` | Pending Action id and summary, with whether the recipient is saved or a contract | 23.2, 23.5 |
| `prepare_contract_call` | prepare | `{ to, signature?, args?, data?, value? }` | Pending Action id and summary; always waits for the owner | 23.2, 23.6–23.7 |
| `prepare_revoke` | prepare | `{ token, spender, via? }` | Pending Action id and summary | 23.2, 23.8 |
| `prepare_wrap` | prepare | `{ direction: "wrap"\|"unwrap", amount }` | Pending Action id and summary | 11, 23.8 |
| `prepare_open_position` | prepare | `{ tokenA, tokenB, version, feePct?, range, amountA?, amountB? }`; `range` is `{ min, max }`, `{ percent }` or `"full"` | Pending Action id and summary: pool, ticks, prices, amounts with maximums and minimums, the market price checked against, the deposit's share of the pool | 24.5–24.8 |
| `prepare_add_liquidity` | prepare | `{ version, positionId, token, amount }` | Pending Action id and summary | 24.5–24.8 |
| `prepare_remove_liquidity` | prepare | `{ version, positionId, percent }` | Pending Action id and summary, with fees collected | 24.5–24.8 |
| `prepare_collect_fees` | prepare | `{ version, positionId }` | Pending Action id and summary | 24.5–24.8 |
| `prepare_rebalance_position` | prepare | `{ version, positionId, range }`; `range` as for `prepare_open_position`, in the position's base and quote | Pending Action id and summary: the old range, what the removal pays, the swap with its minimum and price impact, the new range and deposit, the market price at the price the swap leaves | 24.10 |
| `pause_autopilot` | tighten | `{ reason }` | new status | 13.4 |

```ts
export interface ToolRecord {
  id: string; sessionId: string; conversationId: string; tool: string;
  input: unknown; status: "ok" | "error"; data: unknown; error?: string;
  startedAt: number; finishedAt: number;
}
export interface ChartSpec {
  kind: "allocation" | "price_history" | "quote_breakdown" | "position_range";
  title: string; source: string; range: { fromBlock?: bigint; toBlock?: bigint; from?: number; to?: number };
  series: { name: string; points: { x: number | string; y: number }[] }[];
  marks?: { label: string; y: number }[];   // e.g. position range bounds, current price
}
```

**Price history.** For each window, the Daemon picks the deepest v3 pool for the pair, either direct or through WETH, and builds 48 evenly spaced blocks across the window from the latest block and the average block time. At each block it reads `slot0` with a batched historical `eth_call`. A fork profile forwards these older blocks to its upstream RPC.

### Harness adapters (`apps/daemon/src/harness`)

```ts
export type HarnessId = "claude-code" | "codex" | "omp";
export type InferenceSource =
  | { kind: "subscription"; vendor: "anthropic" | "openai"; model?: string }  // no model: the CLI's default
  | { kind: "anthropic-api"; model: string }
  | { kind: "openai-compatible"; sourceId: string; baseUrl: string; model: string; hasKey: boolean };
export interface HarnessStatus {
  installed: boolean; version?: string; meetsMinimum: boolean;
  signedIn: boolean | "unknown";       // from the CLI's own status command; never by reading credential files
}
export interface HarnessAdapter {
  id: HarnessId;
  supports(src: InferenceSource): boolean;
  status(): Promise<HarnessStatus>;
  models?(): Promise<string[]>;        // what a subscription conversation may pick
  start(o: {
    sessionDir: string; env: Record<string, string>; source: InferenceSource;
    instructions: string; mcp: { command: string; args: string[]; env: Record<string, string> };
    relay?: { baseUrl: string; token: string }; resumeId?: string;
  }): Promise<HarnessRun>;
}
export interface HarnessRun {
  send(text: string): Promise<void>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
  nativeId(): string | undefined;      // for resume after restart
  events: AsyncIterable<
    | { type: "text"; delta: string }
    | { type: "tool_use"; name: string; input: unknown }   // used only to place the Daemon's ToolRecord in the transcript
    | { type: "turn_end" }
    | { type: "error"; message: string }>;
}
```

**Common launch rules** (`launch.ts`) (Req 3.3, 7.6, 14.5):
- **Working directory.**
  - Each session gets a fresh `sessionDir` under `$XDG_RUNTIME_DIR/epu-chain-agent/sessions/<id>/`, mode 0700. It contains only the tool configuration and instructions.
  - It sits outside the home directory on purpose. Codex searches every parent folder for `.agents/skills`, so a folder under the home directory picks up the user's personal skills (verified 2026-12-03).
  - The files are rewritten at every launch. Each Harness keeps its own session history in its own home.
- **Environment.** The environment is built from an allowlist: `PATH`, `LANG`, `TERM`, `TMPDIR`, `USER`, `XDG_RUNTIME_DIR`. Then the adapter sets `HOME` and its own variables.
- **No Secrets.** Before spawning, the Daemon scans the arguments and environment for any vault value, and aborts on a match.
- **MCP shim.** Every Harness gets the same MCP entry: the Daemon's own Bun running the shim, bundled once per start into `$XDG_RUNTIME_DIR/epu-chain-agent/shim/shim.js`, with `EPU_MCP_URL` and `EPU_SESSION_TOKEN` in its environment.

#### Verified lockdown (2026-12-03)

**How this was checked.** Each Harness was pointed at a local stub that records the model request and refuses it, with a two-tool test MCP server attached. Nothing was sent to a real model. The tables below list exactly what each Harness would have sent.

| Harness | Launch | What the model saw |
|---|---|---|
| Claude Code 2.1.336 | flags: `-p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --tools "" --strict-mcp-config --mcp-config <dir>/mcp.json --allowedTools "mcp__epu__*" --permission-mode dontAsk --setting-sources project --disable-slash-commands --system-prompt <App instructions> [--resume <id>]`; env: `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`; `HOME` is the user's real home, so their own sign-in works | Our MCP tools, plus Claude Code's inert `DeferredToolPlaceholder` ("never call this tool"). No user `CLAUDE.md`, memory, skills or hooks. The context is our prompt plus an environment block. |
| Claude Code, API-key mode | the same, plus `--bare` and `--model <model>`; env `ANTHROPIC_BASE_URL=<relay>/relay/anthropic`, `ANTHROPIC_API_KEY=<relay token>`, and `HOME=<state>/home` (App-owned, since no sign-in is needed) (`--bare` accepts only an API key or `apiKeyHelper`, and the relay accepts the token in `x-api-key`) | Our MCP tools only, with a 393-character system prompt before ours. |
| Codex CLI 0.173.0 | `codex exec --json --ignore-rules --skip-git-repo-check --sandbox read-only -C <dir>`; `--disable` each of `shell_tool unified_exec apps browser_use browser_use_external in_app_browser computer_use image_generation memories plugins hooks tool_suggest skill_search sleep_tool goals view_image`; `-c web_search="disabled"`; `-c mcp_servers.epu.{command,args,env}=…`; env `CODEX_HOME=<app>/codex-home`, `HOME=<app>/codex-user-home`; one process per turn, continued with `exec resume <id>` | Codex's code-mode `exec` tool (a JavaScript isolate with no file system or network) that calls nested tools. The nested tools left are `apply_patch`, the MCP resource readers and a clock. Top-level tools left: `wait`, `request_user_input`, `send_message_to_user_async`, and the subagent tools (`spawn_agent` and others), which `--disable multi_agent` did not remove. Our server appears as a deferred namespace. Four bundled Codex skills are described. There is no shell, web, browser or image tool, and no user `AGENTS.md` or skills. |
| OMP 19.4.1 | `omp --mode rpc --no-ui --no-title --offline --no-skills --no-extensions --no-rules --no-context-files --no-lsp --cwd <dir> --model epu-relay/<model> --tools <mcp__epu_… names> --system-prompt <App instructions> --config <overlay: mcp.startupTimeoutMs 10000>`; env `PI_CODING_AGENT_DIR=<state>/agent` (holds `models.yml` and `mcp.json`), `HOME=<state>/home`, where `<state>` is the conversation's App-owned folder | Our MCP tools, plus OMP's `report_issue`, which records a tool complaint locally. No user context files, skills or rules. |

**What each setting is for:**
- **Codex homes.**
  - A Codex home owned by the App is the only way found to stop Codex loading the user's global `AGENTS.md`. Neither `--ignore-user-config` nor `project_doc_max_bytes=0` stopped it.
  - The user signs in once with Codex's own flow, in that `CODEX_HOME`: with **Sign in to Codex** in the App (Req 7.8, below), or with `epu-chain login codex` in a terminal. The App never touches the resulting credential file (Req 7.2). Sign-in is read from `codex login status`. A sign-in in the user's own `~/.codex` is not used, because that home also holds the user's instructions, settings and MCP servers.
- **Codex turns.** `exec resume` has no `--sandbox` or `-C`, so the read-only sandbox is set with `-c sandbox_mode="read-only"` on every turn and the process runs in the session folder. The prompt goes on stdin (`-`), not in the arguments. `view_image` is not a 0.173.0 feature flag, so it is not passed.
- **Codex tool names.** Codex offers MCP servers to the model as a deferred `mcp__epu` namespace, called from its `exec` tool as `tools.mcp__epu__<tool>`. The `AGENTS.md` written for Codex adds that sentence and the tool names to the App instructions.
- **OMP flags.**
  - `--no-skills` is required. Without it, OMP made one model call per installed skill to summarize it (15 calls in the test), which a paid key would be billed for.
  - Its own `HOME` is required. Otherwise OMP writes every failed model request, conversation included, to `~/.omp/logs/http-400-requests/` in the user's real home.
  - MCP tools must be named in `--tools`. They are registered as `mcp__<server>_<tool>`, and without that flag they were not sent at all.
- **The OMP agent directory** is App-owned and contains no subscription sign-ins (Req 7.4).
- **Codex subagents.** A subagent started with `spawn_agent` must run under the same disabled features, sandbox and homes as its parent. The Daemon checks this at runtime, once per installed Codex version and model, before offering the connection or starting a conversation (`src/harness/codex-check.ts`). Codex picks a model's tools from its catalog entry, so a model the owner picks is checked by its own name:
  - Codex runs once with the App's real flags, in a throwaway home, against a local scripted model on loopback. No real model is called.
  - The model spawns a subagent and waits for it. Every model request is inspected: each agent's tools must be within the verified set (`exec`, `wait`, the user-question tools and the subagent tools), and its turn metadata must report the read-only sandbox.
  - If any agent gets anything more, or the subagent makes no request although `spawn_agent` was offered, the check fails. A model offered no way to start a subagent has none to check. On Codex 0.173.0, `gpt-5.6-luna` is offered only `exec`, `wait` and `request_user_input`, and passes; `gpt-5.5` is offered `apply_patch`, `view_image` and `tool_search`, and fails.
  - When the default model fails, the connection is unavailable with reason `lockdownFailed`. When a picked model fails, it leaves the picker and starting a conversation with it is refused.
  - During a turn, a `command_execution`, `file_change` or `web_search` item ends the turn with an error.

**Confirmed for Codex 0.173.0 (2026-12-04):**
- `apply_patch` is refused under the read-only sandbox ("writing is blocked by read-only sandbox"), and no file is written;
- MCP tool calls through `exec` run without an approval prompt;
- Codex loads `AGENTS.md` from the session folder under the App-owned homes, and nothing from the user's own Codex home;
- a subagent's request has the same tools as its parent minus the async user-question tools, under the read-only sandbox.

**Turn handling.**
- **Claude Code** keeps one process per conversation and reads one JSON user message per line on stdin.
- **Codex** runs one process per turn and continues with `exec resume <thread id>`.
- **OMP** keeps one process per conversation and is driven with RPC `prompt` and `abort` commands.

**Proposal status (Req 9.6).** The owner approves or rejects a proposal in the app, and nothing tells the agent. Without help, an agent repeats the status it last saw, for example that a removal it proposed still waits when the owner approved it minutes ago. So each owner message reaches the Harness with a note ahead of it (`harness/action-note.ts`):
- It lists the conversation's Pending Actions with any logged event other than their preparation since the owner's previous message, then those still awaiting approval and not yet expired (`Store.actionUpdates`). Each change is told once, in the first message after it.
- Each line is the action's ID, kind and status in words, such as `- pa_… (liquidity): confirmed onchain`. Nothing else goes in: titles and summaries can carry token names, which a token's creator chooses.
- The note opens by saying it comes from the app, not the owner, and that `get_pending_action` has the details. The agent instructions say never to report a proposal's status from memory.
- The first message of a conversation gets no note. The owner's message is stored and shown as written; only the Harness gets the note.

**Subscription models (Req 6.10).** A subscription conversation runs the CLI's own default model unless the owner picks one in **New conversation**. The conversation keeps the pick, and it is passed on every turn:
- **Claude Code** offers the aliases `fable`, `opus`, `sonnet` and `haiku`, which it resolves to the latest model of each family. The plan decides which of them it may use, and Claude Code reports a refusal in the chat. The pick is passed as `--model`.
- **Codex** offers what `codex debug models` lists as visible, best first. That is its model catalog, which it refreshes for the signed-in account, and the list is kept for ten minutes. Once listed, each model gets the lockdown check in the background, one at a time; a model that fails is left out of the list, and a start waits for its model's check. The pick is passed as `-m` on the first turn and on every `exec resume`, since a resumed turn otherwise takes the default. If the catalog cannot be read, only the default is offered.
- A model name must start with a letter or digit and hold only letters, digits and `._:/[]-`, so it can never be read as an option of the CLI. The chat header shows the model next to the Harness.

**Codex sign-in from the App (Req 7.8).** A Codex connection that is not signed in shows **Sign in to Codex** in **New conversation** and in Settings → Connections.
- The Daemon runs `codex login`, or `codex login --device-auth` for a one-time code, with the App's Codex homes and the Daemon's minimal environment. That environment has no display, so Codex prints its sign-in link instead of opening a browser.
- The Daemon passes on only the first link Codex prints on `https://auth.openai.com` and, for the code flow, the one-time code on the line after the one that names it. It reads complete lines only, with colour codes removed. No other link is passed on; if Codex shows none within 20 seconds, the sign-in fails.
- The UI shows the link, and the desktop app opens it in the system browser. The browser flow returns to Codex's own login server on `127.0.0.1:1455`, so it needs a browser on the same computer. The one-time code works from any device.
- The UI asks every 2 seconds how the sign-in is going. Codex writes its credentials into its home and exits; the connection list then reads `codex login status` again and the connection opens.
- One sign-in runs at a time. Starting another, cancelling, 15 minutes passing or the Daemon stopping ends it with SIGTERM, which Codex's npm launcher passes on to the native binary. On Codex 0.173.0, switching flows or cancelling closed port 1455 and left no Codex process.

**Connection status (Req 6.8).** A connection is listed as unavailable when:
- the Harness is not installed;
- its version is below the tested minimum;
- it reports it is not signed in;
- its API key is not set yet;
- its runtime lockdown check failed (Codex);
- or the upstream check fails, through `GET /models` with the stored key (no model call).

**Local model servers (Req 6.9).** `Conversations.localModels` asks `http://127.0.0.1:<port>/v1/models` on the default ports of Ollama (11434), LM Studio (1234), llama.cpp (8080), vLLM (8000), Jan (1337) and KoboldCpp (5001), each with a 1.5-second limit and no key. A server that lists at least one model is offered, marked with the saved endpoint at the same address if there is one; `localhost` and `127.0.0.1`, and a trailing slash, count as the same address. Nothing is saved until the owner adds a server, which saves an ordinary OpenAI-compatible endpoint. The answer also carries OMP's install state, so the UI can say when it is missing or too old.

### Model relay (`apps/daemon/src/relay`)

```ts
// A Relay Token is a `relay` token bound to a session; the session holds one upstream.
export type Upstream =
  | { kind: "anthropic"; base: string /* https://api.anthropic.com/v1 */; keyName: "anthropic.apiKey" }
  | { kind: "openai-compatible"; base: string; keyName?: `openai.${string}.apiKey` };
```

`base` is the URL a client of that API uses as its base, ending in `/v1`. The relay appends the allowed path that follows `/relay/<family>/v1`.

**Per request** (Req 8):
1. Hash the bearer token, from `Authorization` or `x-api-key`, and look up its session and upstream. If none matches, or the session has ended, return 401. A token for the other provider family gets 403.
2. Allow only the routes listed in the HTTP surface table.
3. Copy the request to `upstream.base + path + query` with these header changes:
   - remove `Authorization`, `x-api-key`, `Host`, cookies, `Origin`, `Referer`, hop-by-hop headers, `Accept-Encoding` and `x-epu-*`;
   - for Anthropic, set `x-api-key` from the vault and keep `anthropic-version` and `anthropic-beta`;
   - for an OpenAI-compatible source with a key, set `Authorization: Bearer <key>`.
4. Stream a successful response body back unchanged, without `Set-Cookie` or encoding headers.
   - An error response is read whole (up to 256 KiB) and every vault value in it is redacted before it is returned. Providers often quote the key they were sent in an error, and the Harness would pass that text to the model.
   - A response header that carries a Secret is dropped.
   - A redirect from the provider becomes a 502 and is never followed, so traffic reaches only that upstream.

Logs record only the method, path, session ID, status and duration. A subscription session never gets a relay route. The Daemon keeps idle connections open for 255 seconds so a paused model stream is not cut off.

### MCP shim (`apps/shim`)

The shim is a stdio MCP server built with the MCP SDK. It forwards `tools/list` and `tools/call` to the Daemon's `/mcp` through a Streamable HTTP client, sending `Authorization: Bearer $EPU_SESSION_TOKEN`. It holds no logic and no Secrets. A session token copied out of the shim's configuration reaches only `/mcp`, with that session's rights, until the session ends (Req 14.4).

### UI (`apps/web`)

- **Layout:**
  - **Left column:** conversations, plus a "New conversation" button with a Model Connection picker that shows availability reasons. When no local or OpenAI-compatible connection exists, the picker also shows the model servers found on this computer, each with an **Add** button, and a box for another address (Req 6.9). Below them, links to the Portfolio page, Activity and Settings.
  - **Center:** the chat. Tool records render as cards and charts, keyed by record ID.
  - **Right panel:**
    - wallet state (Sealed, Locked or Unlocked, with Lock and Unlock buttons);
    - Approval Mode;
    - a Pause button;
    - pending approvals;
    - portfolio total and the six largest holdings. When there are more, a **View all N assets** button opens the Portfolio page, so a cut list never passes for the whole portfolio (Req 22.5).
- **Settings:**
  - Chains;
  - Secrets (write-only fields);
  - Keystores (create, import key, import from Foundry);
  - Policy (loosening asks for the password inline), including the Address Book: add an address with a label (a Loosening Change) or remove one; and, for each allowed chain, the Chain Profile's Uniswap contracts (Universal Router, Permit2, the wrapped native token, both position managers) as checkboxes, where allowing one is a Loosening Change (Req 24.9);
  - Connections (OpenAI-compatible sources, Anthropic key).
- **Activity view:** filterable by type.
- **Portfolio page** (Req 22). It reads `GET /api/owner/portfolio`, the same read as the panel, and reloads when an action is confirmed. A **Positions** section (Req 24.4) lists each liquidity position with its pair, fee, a range bar marking the current price, an in-range or out-of-range badge, amounts, fees and value; the total adds them. An input saves a v4 position ID the App did not mint.
  - Every holding: symbol, amount, price, value and share of the total, largest first. Unpriced holdings come last, marked "no price".
  - The share is drawn as a bar in its row, so the table is also the allocation view.
  - The total, chain, fork badge, block and price source.
  - A note naming the tracked assets (`tracked` in the portfolio read): the native asset and the Chain Profile's tokens. Other tokens in the wallet are not counted, and the note says so.
  - It opens in the main area. A **Back** button returns to the view it was opened from.
- **Approval card:**
  - a title for its kind: a swap, a wrap or unwrap, a send with its recipient's Address Book label or a "not saved" mark and a contract mark, a contract call with its function, a revoke, or a liquidity action with its pool;
  - for a liquidity action, the range bar, the deposit or withdrawal with its maximums and minimums, fees collected, the market price the pool was checked against and the deposit's share of the pool, that it pays only the account, and that it counts nothing toward the caps;
  - each decoded step in plain words, naming the Chain Profile's contracts;
  - the simulated deltas;
  - the router address and version;
  - expiry countdown;
  - Policy result with each violation;
  - Approve and Reject buttons.
- **Owner token.** It lives in a React context in memory only. Reloading the page means signing in again.
- **Serving.** The Daemon serves the built UI (`apps/web/dist`) on its own loopback origin for any GET outside `/api/`, `/mcp` and `/relay/`, falling back to `index.html`. Every UI response carries a Content-Security-Policy that allows scripts and connections only from that origin and forbids framing. In development, Vite proxies `/api` to the Daemon, which is started with `EPU_CHAIN_DEV_ORIGIN` set to the Vite origin.
- **Live updates.** The UI reads `GET /api/owner/events` with `fetch` and parses the server-sent events itself, because `EventSource` cannot send the owner token. It reconnects after a drop and returns to sign-in when the Daemon is sealed.
- **Figures.** Cards and charts are drawn from each Tool record's `data` and from Pending Actions, never from the model's text (Property 13). The wallet panel's total comes from `GET /api/owner/portfolio`, the same read as `get_portfolio`.

### CLI (`apps/cli`, binary `epu-chain`)

```text
epu-chain status                 # GET /api/status
epu-chain unlock [--minutes N]   # login + unlock; password from a no-echo TTY prompt
epu-chain lock                   # POST /api/lock
epu-chain pause                  # POST /api/pause
epu-chain resume                 # password prompt, then POST /api/owner/resume
epu-chain daemon                 # start the Daemon in the foreground
epu-chain login codex            # run `codex login` with the App's CODEX_HOME, in this terminal
```

The CLI refuses to prompt unless stdin is a TTY. It has no `--password` flag and reads no password from the environment (Req 5.1–5.2, 17).

### Desktop app (`apps/desktop`)

The Desktop App is a Tauri 2 shell written in Rust (Req 21). It adds no features of its own: it runs the Daemon and shows the Daemon's UI in a native window. It is built for Linux only.

**Bundled assets.** The Daemon normally finds its files next to its source. These are the web UI build, the Chain Profiles, the MCP shim and the agent instructions. `scripts/desktop-bundle.ts` builds a self-contained copy into `apps/desktop/src-tauri/resources/app/` (not committed):

- `daemon.js`: `apps/daemon/src/main.ts` bundled for Bun;
- `shim.js`: the MCP shim, prebuilt, so the Daemon does not bundle it at start;
- `web/`: the Vite build of the UI;
- `chains/`: the shipped Chain Profiles;
- `instructions.md`: the agent instructions.

The folder also holds `licenses/bun.md`, the license of the Bun the app ships. When `EPU_CHAIN_ASSETS_DIR` names such a folder, the Daemon reads all five from there instead of the source tree. Nothing else changes. The data folder, keystore folder and port are the same as for `epu-chain daemon`, so the CLI and the Desktop App share one wallet.

**Bundled Bun.** The packages carry the Bun the Daemon runs on, so the app needs no Bun on the user's computer. `scripts/desktop-bun.ts`, run by the asset bundle, places it:

- It downloads Bun 1.4.4's official release for the build's target: the x64 baseline build, which also runs on CPUs without AVX2, or the arm64 build.
- It checks the archive's SHA-256 against the value pinned from the release's `SHASUMS256.txt`. An archive that does not match is neither kept nor unpacked. The verified archive is cached in `apps/desktop/src-tauri/binaries/.cache` and checked again on every run.
- It unpacks `bun`, checks that it reports 1.4.4, and writes it as Tauri's sidecar `binaries/epu-chain-bun-<target triple>` (not committed).
- Tauri installs the sidecar next to the shell's binary: `/usr/bin/epu-chain-bun` from the `.deb`, `usr/bin` inside the AppImage. A name of its own keeps it from standing in for a `bun` the user installed. Building the AppImage gives the binary a library search path into the image. Bun needs only glibc's libraries, which the image does not carry, so it still loads the system's.
- A test keeps the version equal to the repository's `packageManager` and to CI's Bun.

**Startup.**
1. **One instance.** A second launch focuses the existing window (`tauri-plugin-single-instance`).
2. **Loading page.** The window first shows a bundled static page while the steps below run.
3. **`PATH`.** Programs started from a desktop menu do not get the `PATH` a terminal sets up, where Foundry, `claude`, `codex` and `omp` usually live. The shell runs the user's `$SHELL` as a login, interactive shell with a 5-second timeout and reads its `PATH` between two marker strings. If that fails, it uses its own `PATH` plus `~/.bun/bin`, `~/.local/bin` and `~/.foundry/bin`.
4. **Bun.** Use the bundled `epu-chain-bun` next to the shell's own binary, and check that it runs (`--version`). A missing file, or one that cannot run, such as a build for another CPU, is reported on the loading page.
5. **Port.** Read `/proc/net/tcp` for a listener on `127.0.0.1:<port>` (`EPU_CHAIN_PORT`, default 4870).
   - A listener owned by another OS user is refused. Another local user could otherwise stand up a look-alike page and collect the wallet password.
   - A listener owned by this user must answer `GET /api/status` with the Daemon's status shape. The shell then uses it and leaves it running on quit.
   - With no listener, the shell starts the Daemon.
6. **Start.** Run `epu-chain-bun <assets>/daemon.js` with the login `PATH` and `EPU_CHAIN_ASSETS_DIR`, and the rest of the environment inherited. The Daemon starts the MCP shim with the Bun it runs on, so Harnesses reach it through the bundled Bun too.
   - Output goes to `$XDG_STATE_HOME/epu-chain-agent/desktop-daemon.log`, replaced at each start. The Daemon's log carries no Secrets (Property 1).
   - The child gets `PR_SET_PDEATHSIG(SIGTERM)`, so it stops even if the shell is killed.
   - The shell polls `/api/status` every 200 ms for up to 30 seconds. If the Daemon exits or times out, the loading page shows the reason, the log path and the log's last lines.
7. **Open.** Navigate the window to `http://127.0.0.1:<port>/`. The page's origin is the Daemon's own, so the Host and Origin checks are unchanged.

**Quit.** Closing the window quits the app. If the shell started the Daemon, it sends `SIGTERM`, which stops conversations, seals the wallet and closes the store. It waits up to 5 seconds, then sends `SIGKILL`. A Daemon the shell did not start is left running.

**Window confinement** (Req 21.5).
- No Tauri commands are defined and no capability is granted, so neither the loading page nor the UI can call into the shell.
- Navigation is allowed only to the loading page and to `http://127.0.0.1:<port>`.
- Other `http` and `https` links, including block explorer links and `target="_blank"`, open in the system browser through `tauri-plugin-opener`. Every other scheme is dropped.

**Packaging.** `bun run desktop:build` runs the asset bundle, which also places Bun, and then `tauri build` for a `.deb` and an AppImage. The packages carry the shell, the assets and Bun. They do not carry Foundry or any Harness.

**Limits.**
- The port check runs at startup. If the Daemon dies later and another user binds the port, the window would load that user's page. Restart the Desktop App after a Daemon crash.
- The CLI still trusts whatever answers on the loopback port.
- WebKitGTK renders the UI, not Chrome. The Playwright smoke test runs in Chrome.

### Demo fork (`scripts/demo-fork.ts`)

`bun run demo-fork` sets up the running App for a demo on a local fork of Ethereum mainnet (Req 19.1). It runs in its own terminal and keeps the fork alive until Ctrl-C:

1. **Start the fork.** Anvil forks mainnet at the latest block (or `--block N`) on loopback port 8546 (or `--port N`).
   - The mainnet RPC URL comes from `EPU_FORK_RPC_URL`. It often carries an API key, so it never goes on a command line, where other local users could read it from the process list.
   - Instead, Anvil forks from a loopback relay inside the script, which forwards JSON-RPC to the URL held in memory. The relay never echoes the URL, even in errors.
2. **Make a fork-only Keystore active.**
   - A fresh App gets a new fork-only Keystore, `demo-fork`, through the setup route, with a password typed twice at a no-echo prompt.
   - Otherwise the script signs in with the wallet password. If the active Keystore is not fork-only, it asks before creating `demo-fork` with the same password, or before switching to an existing fork-only Keystore. Saying no stops the script with nothing changed. The owner can switch back in Settings → Keystores.
3. **Point the App at the fork.**
   - Store the fork's loopback URL as `rpc.mainnet-fork`.
   - If the Trading API key is not set, offer a hidden prompt for it; it can be skipped. Mainnet swaps use it; the fork always swaps through the direct route.
   - Fund the account with `anvil_setBalance` (10 ETH, or `--eth N`).
   - Activate `mainnet-fork`.
4. **Print the next steps.** These are the App's URL, the funded address and a few prompts to try. Nothing secret is printed.

The task plan named a shell script; it is TypeScript instead, so it can reuse the CLI's no-echo prompt and the loopback check on the App's URL.

## Data Models

### SQLite (`$XDG_DATA_HOME/epu-chain-agent/app.db`, schema version 1)

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);           -- schema_version = '1'
CREATE TABLE keystores (name TEXT PRIMARY KEY, path TEXT NOT NULL, address TEXT NOT NULL,
  fork_only INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 0);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);       -- policy JSON, active profile, connections
CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, harness TEXT NOT NULL,
  source TEXT NOT NULL, native_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')), text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE tool_records (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, session_id TEXT NOT NULL,
  tool TEXT NOT NULL, input TEXT NOT NULL, status TEXT NOT NULL, data TEXT, error TEXT,
  started_at INTEGER NOT NULL, finished_at INTEGER);
CREATE TABLE pending_actions (id TEXT PRIMARY KEY, conversation_id TEXT, session_id TEXT, profile_id TEXT NOT NULL,
  account TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ui','cli','agent','autopilot','daemon')),
  action_id TEXT, tx_hash TEXT, usd_out REAL, detail TEXT NOT NULL);
CREATE INDEX activity_at ON activity(at);
```

`activity.type` takes one of these values:
- `action.prepared`, `action.approved`, `action.rejected`, `action.expired`, `action.refused`, `action.submitted`, `action.confirmed`, `action.failed`;
- `wallet.unlock`, `wallet.lock`;
- `autopilot.pause`, `autopilot.resume`;
- `policy.change`;
- `chain.activate`.

`detail` is JSON built only from non-secret fields (Req 3.2, 13.5, 16).

### Files on disk

| Path | Mode | Contents |
|---|---|---|
| `~/.foundry/keystores/<name>` | 0600 | Web3 Secret Storage v3 (scrypt) |
| `$XDG_DATA_HOME/epu-chain-agent/vault.json` | 0600 | `VaultFile` |
| `$XDG_DATA_HOME/epu-chain-agent/app.db` | 0600 | SQLite, no Secrets |
| `$XDG_RUNTIME_DIR/epu-chain-agent/sessions/<id>/` | 0700 | `mcp.json`, OMP's config overlay, `AGENTS.md`; created at each launch and removed when the session ends |
| `$XDG_RUNTIME_DIR/epu-chain-agent/shim/shim.js` | 0700 dir | the MCP shim, bundled at Daemon start (the Desktop App uses its prebuilt copy instead) |
| `$XDG_STATE_HOME/epu-chain-agent/desktop-daemon.log` | 0600 | output of the Daemon the Desktop App started, replaced at each start |
| `$XDG_DATA_HOME/epu-chain-agent/codex-home/` | 0700 | Codex's own state and the user's Codex sign-in (written by `codex login`, never read by the App) |
| `$XDG_DATA_HOME/epu-chain-agent/codex-user-home/` | 0700 | `HOME` for Codex, so it never reads or writes the user's real home |
| `$XDG_DATA_HOME/epu-chain-agent/harness/<conversation>/` | 0700 | per conversation: `home/` (`HOME` for OMP, and for Claude Code in API-key mode), `agent/` (OMP's `models.yml` with the relay URL and Relay Token only, `mcp.json`, OMP sessions) |
| `chains/*.json` (repo) and `$XDG_CONFIG_HOME/epu-chain-agent/chains/*.json` (user) | – | Chain Profiles (no RPC URLs) |

## Correctness Properties

Property 1: No Secret egress. For any vault contents and any sequence of Tool calls, Harness launches, relay requests and errors, no Secret value appears in a Tool result, a ToolRecord, an Activity entry, a log line, a Harness argument or environment variable, or a file in a `sessionDir`. Validates: Requirements 3.2, 3.3, 7.6, 8.6

Property 2: Token confinement. For any token of kind k, a request to a route family outside k's family is refused with 401 or 403. No token reachable by an agent (`session`, `relay`) is accepted by `/api/owner/*`. Validates: Requirements 1.2, 1.3, 8.3, 14.2

Property 3: No agent signing path. The MCP tool list contains no Tool of tier `approve` or `sign`. No route reachable with a Session or Relay Token can cause `execute`. Validates: Requirements 11.5, 12.1, 14.3

Property 4: Sign gate. `execute(a)` signs only if all of the following hold:
- one of:
  - the owner approved a in Ask mode;
  - the Autopilot runner approved a, while unpaused, with `evaluate` returning `ok`;
- the wallet is unlocked;
- `now < a.expiresAt`;
- re-simulation succeeds;
- re-evaluation passes the safety checks;
- the key that signs is the account a was prepared and simulated for. The owner may switch Keystores while an action waits.

Validates: Requirements 5.3, 11.4, 12.2–12.5

Property 5: Monotone agent influence. For any sequence of agent-reachable operations, every Policy reached is a tightening of the starting Policy (`isTightening(p0, pn)`). Validates: Requirements 13.2–13.4

Property 6: Tightening order. `isTightening` is reflexive and transitive. For any p and q, if both `isTightening(p, q)` and `isTightening(q, p)` hold, then p and q are equal. Validates: Requirement 13.2

Property 7: Self-recipient. For any swap that passes `evaluate`, the simulated `tokenOut` delta of the account is at least `quotedOut × (1 − maxSlippage)`, and no token other than `tokenIn` has a negative delta. For any send that passes, its only outflow is at most `amount` of its token, and its transfer goes to its recipient. Validates: Requirements 11.3, 12.4, 23.5

Property 8: Classic only. For any stored swap action, every step decodes to a known `DecodedStep`, and the swap step's `to` equals the profile's pinned router. Validates: Requirement 11.6

Property 9: Chain binding. A transaction is signed only if its `chainId` equals the active profile's `chainId`, and that value matched the RPC's `eth_chainId` when the profile was activated. Validates: Requirement 2.3

Property 10: Fork separation. The signer never signs with a fork-only Keystore on a non-fork profile, nor with a non-fork Keystore on a fork profile. Validates: Requirement 19.1

Property 11: Keystore round trip. For any non-empty password, `createKeystore` produces a file from which `cast wallet address --keystore` derives the same address. An empty password is refused before any write. Validates: Requirements 4.3, 4.4

Property 12: Relay confinement. For any Relay Token, the relay forwards only to that token's configured upstream, and only to allowlisted paths. After the session ends, the token gets 401. Validates: Requirements 8.3, 8.4

Property 13: Display fidelity. For any ToolRecord, the UI card shows the figures in `record.data`, and a given record renders identically whichever Harness produced it. Validates: Requirements 9.3, 9.5, 15.2

Property 14: Valuation provenance. Every valuation and chart carries a source and a block or time range. Validates: Requirements 10.2, 15.4

## Error Handling

| Condition | Behavior | Surfaced as |
|---|---|---|
| Wrong password | constant-time refusal; 1 s delay after 3 failures | UI or CLI error; activity `wallet.unlock` with outcome `denied` |
| Vault sealed | Tools return `Sealed: ask the owner to sign in` | tool error text |
| `eth_chainId` mismatch | profile not activated | UI banner |
| Trading API 401/403 | "Uniswap API key rejected"; quoting stops | tool error, Settings badge |
| Trading API 429 | backoff 0.5/1/2 s, then error; the quote cache (15 s) absorbs repeats | tool error |
| 404 `NoRouteFoundError` and similar | passes the API's `errorCode` through | tool error |
| `routing !== CLASSIC` or `permitData` present | refuse (`NonClassicRouting`, `TypedDataRequired`) | tool error |
| Simulation revert | action stored as `prepared` with `simulationFailed`; cannot be approved | approval card |
| Re-simulation fails at signing | `refused_by_policy` | activity `action.refused` |
| Tx revert or receipt timeout (3 min) | `failed` with hash | activity `action.failed` |
| Harness missing, old or signed out | connection disabled with a reason | picker |
| Harness crash mid-turn | turn ends with an error event; the session can resume by native ID | chat banner |
| Relay upstream error | status and body passed through, never the key | Harness reports the error |
| Incompatible `app.db` schema | Daemon refuses to start and prints reset instructions; never deletes data | CLI or terminal |

## Testing Strategy

The test runner is `bun test`. Property tests use `fast-check`.

| Area | File | Kind | Properties / Req |
|---|---|---|---|
| Policy evaluate | `packages/policy/test/evaluate.test.ts` | unit + property | P7, Req 12–13 |
| Tighten order | `packages/policy/test/order.test.ts` | property | P5, P6 |
| Decoder | `packages/uniswap/test/decode.test.ts` | unit, fixtures from real Trading API responses | P8 |
| Trading API client | `packages/uniswap/test/trading-api.test.ts` | unit with recorded fixtures; live test gated on a key | 10.3, 11.6 |
| Onchain reads | `packages/uniswap/test/onchain.fork.test.ts` | Anvil fork, gated on the RPC | 10.1, 10.6, P14 |
| Keystore and vault | `packages/chain/test/keystore.test.ts` | unit + `cast` cross-check | P11, 3.1 |
| Token confinement | `apps/daemon/test/auth.test.ts` | route matrix | P2, P3 |
| Secret egress | `apps/daemon/test/canary.test.ts` | seed canary Secrets, the password and the private key. Then run owner routes, every tool, approve error paths, both relays against upstreams that echo the key, and a launch of every Harness for every source kind (a fake binary in `test/fixtures` that records its arguments, environment and visible files and calls the relay). Scan every response, record, log line, launch and file on disk. With a mainnet RPC, a real fork swap runs through a canary-keyed RPC URL and is scanned too. A canary Trading API key is saved, and the run fails if any request reaches the Trading API, since a fork swaps through the direct route | P1 |
| Relay | `apps/daemon/test/relay.test.ts` | stub upstream | P12 |
| Sign gate | `apps/daemon/test/execute.test.ts` | state matrix | P4, P9, P10 |
| End-to-end swap | `apps/daemon/test/swap.fork.test.ts` | Anvil fork with a Trading API key saved: ETH→USDC and USDC→ETH (approval steps) through the direct route, the key never used or logged | 11, 12 |
| Direct route | `packages/uniswap/test/direct.test.ts`, `apps/daemon/test/direct.fork.test.ts` | path and command encoding for every swap shape, each accepted by the decoder; on an Anvil fork without a key, exact-in and exact-out swaps both ways confirm onchain, and an off-price quote is refused | 10.4, 11.7–11.9 |
| Harness adapters | `apps/daemon/test/harness/*.test.ts` | fake binaries replay recorded JSONL | 6, 7 |
| Harness lockdown | `apps/daemon/test/harness/lockdown.test.ts` (Claude Code), `harness/conversations.e2e.test.ts` (OMP), `harness/codex.test.ts` (Codex, plus the runtime check) | runs each installed Harness with the real launch settings against a capture stub; asserts the tool list is exactly the `epu` tools plus the known extras, and that no canary text from the user's real instruction files appears; skipped when a Harness is missing | 7.4–7.6, 14.5, P1 |
| UI | `apps/web/e2e/smoke.spec.ts` | Playwright: sign in, chat with a fake harness, approve | 9, P13 |

Live checks for each Harness are a manual checklist in `docs/testing.md`, and are not counted as automated proof.

## Open items to verify during implementation

1. **Trading API permits.** *Resolved 2026-12-04:* `generatePermitAsTransaction: true` returns `permitTransaction` as an onchain `Permit2.approve` for the exact amount with `permitData: null`, so the proxy-approval flow is not needed. The decoder accepts the API's 22-byte calldata tag after the router arguments and nothing else.
2. **Codex leftovers.** *Resolved 2026-12-04:* see "Confirmed for Codex 0.173.0" under Harness adapters. Subagent inheritance is enforced at runtime by the lockdown check. A real ChatGPT sign-in through these flags is still to be tried by the owner.
3. **Claude Code status.** Confirm that the subscription sign-in works with these settings, and find a status command that reports sign-in without reading credential files.
4. **OMP tool names.** Read the exact `mcp__epu_…` names from OMP when the session starts (its "Unknown tools" message lists the registered names), rather than hard-coding them.
5. **Codex terms.** Confirm OpenAI's terms for a third-party app that drives the unmodified Codex CLI with the user's own ChatGPT sign-in, before shipping that connection.
