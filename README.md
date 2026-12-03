# WHOOP MCP

[![M8ven Score](https://m8ven.ai/badge/mcp/nikb12e-whoop-mcp-fxtc8n?v=0f6f7492b1e3e9315337f0642fde158b)](https://m8ven.ai/mcp/nikb12e-whoop-mcp-fxtc8n?s=readme)

A [Model Context Protocol](https://modelcontextprotocol.io) server that gives AI assistants (Claude, ChatGPT and other MCP clients) read access to your own WHOOP data: recovery, HRV, sleep, strain and workouts.

Single file, zero dependencies, runs on Cloudflare Workers. All tools are read only and carry MCP tool annotations.

## Tools

| Tool | What it returns |
|---|---|
| `get_whoop_summary` | Profile, latest recovery, sleep, cycle and workouts for the last N days (default 3, max 14) |
| `get_profile` | Basic profile and body measurements (cached for 6 h) |
| `get_recoveries` | Recovery score, HRV (rMSSD), resting heart rate, SpO2, skin temperature |
| `get_sleeps` | Sleep performance, stages (light, SWS, REM), disturbances, respiratory rate, sleep need |
| `get_workouts` | Sport, strain, average and max heart rate, kilojoules, heart rate zones |
| `get_cycles` | Daily strain, kilojoules, average and max heart rate |

All list tools accept `limit` (1 to 25), `start`, `end` (ISO 8601) and `nextToken` for paging.

## How it works

* WHOOP OAuth 2.0 with `offline` scope; tokens live in a Cloudflare KV namespace and refresh automatically
* Access token cached in memory per isolate, refresh is single flight so parallel calls never invalidate each other's rotating refresh token
* OAuth `state` is random, single use and verified, the refresh token is never shown in HTML
* Hard timeouts and retries on every WHOOP request

## Security

* **Fails closed.** Without `MCP_PATH_TOKEN` or `MCP_API_KEY` the MCP endpoint refuses every request.
* **Only you can connect an account.** `/setup` and `/auth` need your admin key (`ADMIN_TOKEN`, or `MCP_PATH_TOKEN` when that is not set), so nobody who finds your Worker URL can link their own WHOOP account and overwrite your tokens.
* **No public status.** The root page shows nothing about your configuration.
* HTML pages are `no-store`, cannot be framed and never send a `Referer`.
* No secrets in the repository: client ID, client secret and tokens live only in Worker secrets and KV.

## Setup

1. Create an app in the [WHOOP Developer Dashboard](https://developer.whoop.com) and note the client ID and secret.
2. Install and create the KV namespace:
   ```bash
   npm install
   npx wrangler kv namespace create WHOOP_KV
   ```
   Put the returned id into `wrangler.toml`.
3. Add the secrets (never commit them):
   ```bash
   npx wrangler secret put WHOOP_CLIENT_ID
   npx wrangler secret put WHOOP_CLIENT_SECRET
   npx wrangler secret put MCP_PATH_TOKEN
   ```
4. Deploy: `npm run deploy`
5. In the WHOOP dashboard set the redirect URI to `https://<your-worker>.workers.dev/callback`.
6. Open `https://<your-worker>.workers.dev/setup?key=<MCP_PATH_TOKEN>` and click **Connect WHOOP account**.
7. Add the MCP endpoint to your client: `https://<your-worker>.workers.dev/mcp/<MCP_PATH_TOKEN>`

Use a long random value for `MCP_PATH_TOKEN`, for example `openssl rand -hex 32`. Treat the full endpoint URL like a password.

Optional: set `ADMIN_TOKEN` if you want a separate key for `/setup` and `/auth`.

## Development

```bash
cp dev.vars.example .dev.vars   # fill in your values
npm run dev
npm test                        # Node 20+, no dependencies
```

## License

MIT, see [LICENSE](LICENSE). Made by [Nik Bogataj](https://github.com/nikb12e).
