# Uniswap Developer Feedback

Notes from building on the Uniswap Trading API for ETHGlobal Agentic Markets, written as the integration landed. They are submitted through the Uniswap developer feedback form.

What we used: `/quote`, `/swap` and `/check_approval` on Ethereum mainnet, with `generatePermitAsTransaction: true` so every step is a plain transaction. Swaps were signed and sent only on an Anvil fork of mainnet; no transaction went to mainnet itself.

## What helped

- The Trading API documents both `generatePermitAsTransaction` and the `x-permit2-disabled` proxy-approval flow. For an agent wallet that should only ever sign plain transactions, not typed data, these options matter. Confirmed on mainnet: with `generatePermitAsTransaction: true` and `permitAmount: "EXACT"`, an ERC-20 input returns `permitData: null` and a `permitTransaction` that is an onchain `Permit2.approve` for the exact amount, with the router as spender.
- Responses echo `x-universal-router-version`, so a client can refuse an answer built for a different router than the one it allowlists.
- Errors come back as `{ errorCode, detail, requestId }`, with readable `detail` text (for example `NoRouteFoundError`).
- The supported-chains page lists a Universal Router address for each version, which makes it easy to allowlist the exact contract a swap may call.
- Quotes work for a swapper address that holds nothing, so an agent can quote before the wallet is funded.
- Live quotes and swaps for an account on an Anvil fork of mainnet simulated and confirmed on the fork. That made it practical to test the whole flow, approvals included, without real funds.

## Friction from reading the docs (2026-12-03)

- **Tradable tokens.** The FAQ says there is no endpoint that lists all tradable tokens. The OpenAPI spec defines `GET /tokens` with `sort` options. It would help to know which is current.
- **Chain IDs.** The OpenAPI `ChainId` enum includes 81457 and 10143, which are not on the supported-chains page.
- **Quote response fields.** In the `QuoteResponse` examples, `gasFee` and `priceImpact` sit inside `quote`. The schema description does not list those fields.
- **Docs URLs.** Fetching docs pages without the `.md` suffix redirected to an `http://` (not `https://`) `llms.mdx` URL.

## Integration log

Entries are added as each part of the integration lands.

### 2026-12-04: Trading API client and decoder

- **`/swap` ignores `deadline`.** Requesting deadlines of +300 s, +600 s and +3600 s all produced calldata with a deadline about 1800 s ahead. We stopped sending the field and read the deadline from the calldata instead. If `deadline` is meant to work, a note on the accepted range would help; if not, the field could be removed from the request schema.
- **Undocumented calldata suffix.** Router calldata from `/swap` carries 22 bytes after the ABI-encoded `execute` arguments: ASCII `unix`, two bytes, then the 16-byte `quoteId`. The router ignores it, but a client that checks calldata strictly has to special-case it. A sentence in the docs describing this tag (and that it is safe) would save integrators from treating it as tampering.
- **`check_approval` approves Permit2 for the maximum amount** even though the request carries an amount. That is the usual Permit2 pattern; the exact limit is applied in the Permit2 allowance. The docs could say so, since `amount` reads as if it sets the ERC-20 approval.
- **The quote response already includes `swapTransaction`.** Its calldata differs from what `/swap` returns for the same quote (different deadline). It would help to document when to prefer one over the other.
- **Mixed integer encodings.** `value` is hex (`"0x00"`) while `gasLimit`, amounts and `blockNumber` are decimal strings, all in one transaction object.

### 2026-12-04: Approval cards and the fork demo

- **`routeString` has no documented format.** It is the most readable summary of a route, so we show it on the approval card. We found two shapes in practice:
  - `[v2] 35.00% = 0xB4e1…, [v3] 65.00% = [0.05%] 0x88e6…` for split V2/V3 routes;
  - `[v4] 100.00% = [0.05%] [10] [0x000…] 0x<poolId>` for V4, which appears to add the tick spacing and the hooks address.

  We turn these into plain words ("65% through one Uniswap v3 pool (0.05% fee)") and fall back to the raw string for any other shape. A short grammar in the docs, or a structured route field next to it, would let clients rely on it.
### 2026-12-04: Swaps without a Trading API key

For users without a key, the app quotes Uniswap v3 pools through QuoterV2 and encodes the Universal Router call itself.

- **Universal Router 2.1 changed the v3 swap input.** `V3_SWAP_EXACT_IN` and `V3_SWAP_EXACT_OUT` now take a sixth field, `uint256[] minHopPriceX36`. Input encoded with the earlier five fields reverts with `SliceOutOfBounds()`, which does not point at the cause. We found it by decoding a `/swap` response and then reading `Dispatcher.sol`. A note in the command reference, plus a changelog entry for integrators who build calldata themselves, would save that detour. We send the array empty, as the Trading API does.
- **A partly filled exact-input swap is easy to miss.** QuoterV2's `quoteExactInput` does not revert when a pool runs out of liquidity; it quotes the part that fills. The router's v3 exact-input swap also does not require the whole input to be used. If the input was wrapped ETH, or the route runs through WETH, the unused WETH stays in the router. We drop any route whose hop price ends at the swap's price limit, and end such swaps with `UNWRAP_WETH(MSG_SENDER, 0)`. A sentence on this in the quoter or router docs would help anyone building swaps without the API.

Integration code: [`packages/uniswap/src/trading-api.ts`](packages/uniswap/src/trading-api.ts), [`packages/uniswap/src/direct.ts`](packages/uniswap/src/direct.ts) and [`packages/uniswap/src/decode.ts`](packages/uniswap/src/decode.ts).
