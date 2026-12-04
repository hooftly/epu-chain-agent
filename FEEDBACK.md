# Uniswap Developer Feedback

Notes from building on the Uniswap Trading API for ETHGlobal Agentic Markets. They are updated during the build and submitted through the Uniswap developer feedback form.

## What helped

- The Trading API documents both `generatePermitAsTransaction` and the `x-permit2-disabled` proxy-approval flow. For an agent wallet that should only ever sign plain transactions, not typed data, these options matter. Confirmed on mainnet: with `generatePermitAsTransaction: true` and `permitAmount: "EXACT"`, an ERC-20 input returns `permitData: null` and a `permitTransaction` that is an onchain `Permit2.approve` for the exact amount, with the router as spender.
- Responses echo `x-universal-router-version`, so a client can refuse an answer built for a different router than the one it allowlists.
- Errors come back as `{ errorCode, detail, requestId }`, with readable `detail` text (for example `NoRouteFoundError`).
- The supported-chains page lists a Universal Router address for each version, which makes it easy to allowlist the exact contract a swap may call.

## Friction (initial notes from reading the docs, 2026-12-03)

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

Integration code: [`packages/uniswap/src/trading-api.ts`](packages/uniswap/src/trading-api.ts) and [`packages/uniswap/src/decode.ts`](packages/uniswap/src/decode.ts).
