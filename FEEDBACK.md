# Uniswap Developer Feedback

Notes from building on the Uniswap Trading API for ETHGlobal Agentic Markets. They are updated during the build and submitted through the Uniswap developer feedback form.

## What helped

- The Trading API documents both `generatePermitAsTransaction` and the `x-permit2-disabled` proxy-approval flow. For an agent wallet that should only ever sign plain transactions, not typed data, these options matter. *(Behavior to be confirmed during integration.)*
- The supported-chains page lists a Universal Router address for each version, which makes it easy to allowlist the exact contract a swap may call.

## Friction (initial notes from reading the docs, 2026-12-03)

- **Tradable tokens.** The FAQ says there is no endpoint that lists all tradable tokens. The OpenAPI spec defines `GET /tokens` with `sort` options. It would help to know which is current.
- **Chain IDs.** The OpenAPI `ChainId` enum includes 81457 and 10143, which are not on the supported-chains page.
- **Quote response fields.** In the `QuoteResponse` examples, `gasFee` and `priceImpact` sit inside `quote`. The schema description does not list those fields.
- **Docs URLs.** Fetching docs pages without the `.md` suffix redirected to an `http://` (not `https://`) `llms.mdx` URL.

## Integration log

Entries are added as each part of the integration lands.
