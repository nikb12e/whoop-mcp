# Changelog

## 2.1.0 (2026-11-30)

Security
* `/auth` and `/setup` now require the admin key. Before, anyone who knew the Worker URL could start the OAuth flow, connect their own WHOOP account and overwrite the stored tokens.
* The MCP endpoint fails closed: without `MCP_PATH_TOKEN` or `MCP_API_KEY` it returns 503 instead of serving data publicly.
* `/callback` always requires a single use OAuth state from KV (longer, 256 bit state).
* The public root page no longer shows configuration status; status moved to `/setup`.
* HTML responses send `no-store`, `no-referrer`, `X-Frame-Options: DENY` and a strict CSP.

Other
* MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and titles on all six tools.
* All tool descriptions, messages and pages in English.
* Test suite with Node's built in runner (`npm test`), still zero dependencies.

## 2.0.0

* Single flight token refresh, in memory token cache, profile cache, timeouts and retries, verified OAuth state.
