/**
 * WHOOP MCP  |  Cloudflare Worker (single file, zero dependencies)
 *
 * Bindings / secrets:
 *   WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET   WHOOP developer app
 *   WHOOP_KV                               KV namespace for OAuth tokens (+ short lived OAuth state, profile cache)
 *   MCP_PATH_TOKEN  (recommended)          the MCP endpoint is https://<worker>/mcp/<MCP_PATH_TOKEN>
 *   MCP_API_KEY     (alternative)          /mcp accepts "Authorization: Bearer <MCP_API_KEY>" or ?key=<MCP_API_KEY>
 *   ADMIN_TOKEN     (optional)             key for /setup and /auth; falls back to MCP_PATH_TOKEN, then MCP_API_KEY
 *
 * Security model (v2.1.0):
 *   - fail closed: without MCP_PATH_TOKEN or MCP_API_KEY the MCP endpoint refuses every request
 *   - /setup and /auth need the admin key, so nobody else can connect their own WHOOP account
 *     and overwrite your stored tokens
 *   - /callback only accepts a single use OAuth state created by an authorised /auth request (KV required)
 *   - the public root page shows no configuration details
 *   - HTML pages are no-store, cannot be framed and never send a Referer (the admin key is in the URL)
 *
 * Performance (v2.0.0):
 *   - access token kept in memory per isolate; KV is read once instead of on every WHOOP call
 *   - token refresh is single flight, so parallel calls never invalidate each other's rotating refresh token
 *   - profile and body measurements cached for 6 h
 *   - compact JSON output, hard timeouts and retries on every WHOOP request
 */

const WHOOP_AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const WHOOP_TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const WHOOP_API_BASE = "https://api.prod.whoop.com/developer/v2";
const SERVER_VERSION = "2.1.0";
const SCOPES = ["offline", "read:recovery", "read:cycles", "read:workout", "read:sleep", "read:profile", "read:body_measurement"].join(" ");
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Accept",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

const HTML_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/* Every tool only reads WHOOP data: read only, not destructive, idempotent, talks to an external API. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const pageProps = (defLimit) => ({
  limit: { type: "number", description: `Number of records (1 to 25, default ${defLimit}).` },
  start: { type: "string", description: "Start time in ISO 8601 (e.g. 2026-10-01T00:00:00Z)." },
  end: { type: "string", description: "End time in ISO 8601 (e.g. 2026-10-26T23:59:59Z)." },
  nextToken: { type: "string", description: "Token for the next page of results (pagination)." },
});

export const MCP_TOOLS = [
  {
    name: "get_whoop_summary",
    title: "WHOOP summary",
    description: "Overview of the latest WHOOP data: profile, recent recovery, sleep, daily cycles (strain) and workouts.",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "Number of past days to include (default 3, max 14)." } } },
    annotations: { title: "WHOOP summary", ...READ_ONLY },
  },
  {
    name: "get_profile",
    title: "WHOOP profile",
    description: "Basic WHOOP user profile (first name, last name, email, user_id) and body measurements (height, weight, max heart rate).",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "WHOOP profile", ...READ_ONLY },
  },
  {
    name: "get_recoveries",
    title: "Recoveries",
    description: "Recovery data for a period: recovery score, HRV (rMSSD), resting heart rate, SpO2, skin temperature.",
    inputSchema: { type: "object", properties: pageProps(7) },
    annotations: { title: "Recoveries", ...READ_ONLY },
  },
  {
    name: "get_sleeps",
    title: "Sleeps",
    description: "Sleep data: sleep performance and efficiency, stages (light, deep SWS, REM), disturbances, respiratory rate, sleep need.",
    inputSchema: { type: "object", properties: pageProps(7) },
    annotations: { title: "Sleeps", ...READ_ONLY },
  },
  {
    name: "get_workouts",
    title: "Workouts",
    description: "Workouts and activities: sport, strain, average and max heart rate, kilojoules, heart rate zones.",
    inputSchema: { type: "object", properties: pageProps(10) },
    annotations: { title: "Workouts", ...READ_ONLY },
  },
  {
    name: "get_cycles",
    title: "Daily cycles",
    description: "Physiological daily cycles: day strain, kilojoules, average and max heart rate over the day.",
    inputSchema: { type: "object", properties: pageProps(7) },
    annotations: { title: "Daily cycles", ...READ_ONLY },
  },
];

/* ───────────────────────── HTTP helpers ───────────────────────── */

const fetchT = (url, init = {}, ms = 10000) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) });

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const STYLE = `body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#0f172a;line-height:1.6}
.card{border:1px solid #e2e8f0;border-radius:14px;padding:20px;margin-bottom:20px}.btn{display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600}code{background:#f1f5f9;padding:2px 6px;border-radius:4px;word-break:break-all}`;

const htmlPage = (title, body, status = 200) =>
  new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`, {
    status,
    headers: HTML_HEADERS,
  });

const textResponse = (text, status) => new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

/* ───────────────────────── Tokens (memory + KV, single flight refresh) ───────────────────────── */

let memTokens = null; // { access_token, refresh_token, expires_at }
let refreshing = null;

async function getStoredTokens(env) {
  if (memTokens) return memTokens;
  if (env.WHOOP_KV) {
    const raw = await env.WHOOP_KV.get("whoop_tokens", { type: "json" });
    if (raw && (raw.access_token || raw.refresh_token)) return (memTokens = raw);
  }
  if (env.WHOOP_ACCESS_TOKEN || env.WHOOP_REFRESH_TOKEN) {
    return (memTokens = { access_token: env.WHOOP_ACCESS_TOKEN || null, refresh_token: env.WHOOP_REFRESH_TOKEN || null, expires_at: 0 });
  }
  return null;
}

async function saveTokens(env, tokenData) {
  const record = {
    access_token: tokenData.access_token,
    refresh_token: tokenData.refresh_token,
    expires_at: Date.now() + ((tokenData.expires_in || 3600) - 60) * 1000,
    updated_at: new Date().toISOString(),
  };
  memTokens = record;
  if (env.WHOOP_KV) await env.WHOOP_KV.put("whoop_tokens", JSON.stringify(record));
  return record;
}

async function doRefresh(env, refreshToken) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: env.WHOOP_CLIENT_ID,
    client_secret: env.WHOOP_CLIENT_SECRET,
    scope: "offline",
  });
  const resp = await fetchT(WHOOP_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
  if (!resp.ok) {
    const errText = (await resp.text()).slice(0, 300);
    // Another isolate may have rotated the refresh token already: re-read KV once and retry with the newer one.
    if (env.WHOOP_KV) {
      const latest = await env.WHOOP_KV.get("whoop_tokens", { type: "json" });
      if (latest?.refresh_token && latest.refresh_token !== refreshToken) {
        memTokens = latest;
        if (latest.access_token && Date.now() < latest.expires_at) return latest;
        return doRefresh(env, latest.refresh_token);
      }
    }
    throw new Error(`Refreshing the WHOOP token failed (${resp.status}): ${errText}`);
  }
  const data = await resp.json();
  return saveTokens(env, { access_token: data.access_token, refresh_token: data.refresh_token || refreshToken, expires_in: data.expires_in });
}

function refreshAccessToken(env, refreshToken) {
  if (!refreshing) {
    refreshing = doRefresh(env, refreshToken).finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

async function getValidAccessToken(env, force = false) {
  const tokens = await getStoredTokens(env);
  if (!tokens) throw new Error("No WHOOP account is connected yet. Open /setup?key=<your admin key> on this Worker and connect your WHOOP account.");
  if (!force && tokens.access_token && tokens.expires_at && Date.now() < tokens.expires_at) return tokens.access_token;
  if (tokens.refresh_token) return (await refreshAccessToken(env, tokens.refresh_token)).access_token;
  return tokens.access_token;
}

async function whoopFetch(env, path, params = {}) {
  const url = new URL(`${WHOOP_API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));

  for (let attempt = 0; attempt < 3; attempt++) {
    const token = await getValidAccessToken(env, attempt === 1);
    const resp = await fetchT(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
    if (resp.status === 401 && attempt === 0) continue; // force one refresh
    if ((resp.status === 429 || resp.status >= 500) && attempt < 2) {
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      continue;
    }
    if (!resp.ok) throw new Error(`WHOOP API error (${resp.status}) on ${path}: ${(await resp.text()).slice(0, 300)}`);
    return resp.json();
  }
  throw new Error(`WHOOP API is not reachable on ${path}.`);
}

/* Profile + body measurements change almost never: cache in memory and KV. */
let memProfile = null;

async function getProfileCached(env) {
  if (memProfile && Date.now() - memProfile.at < PROFILE_TTL_MS) return memProfile.data;
  if (env.WHOOP_KV) {
    const kv = await env.WHOOP_KV.get("whoop_profile_cache", { type: "json" });
    if (kv && Date.now() - kv.at < PROFILE_TTL_MS) return (memProfile = kv).data;
  }
  const [profile, body] = await Promise.all([
    whoopFetch(env, "/user/profile/basic"),
    whoopFetch(env, "/user/measurement/body").catch((e) => ({ error: e.message })),
  ]);
  const data = { profile, body_measurements: body };
  memProfile = { at: Date.now(), data };
  if (env.WHOOP_KV) await env.WHOOP_KV.put("whoop_profile_cache", JSON.stringify(memProfile), { expirationTtl: 6 * 3600 });
  return data;
}

/* ───────────────────────── Tools ───────────────────────── */

const page = (args, def) => ({ limit: Math.min(Math.max(Number(args.limit) || def, 1), 25), start: args.start, end: args.end, nextToken: args.nextToken });

async function executeTool(env, name, args = {}) {
  switch (name) {
    case "get_profile":
      return getProfileCached(env);
    case "get_recoveries":
      return whoopFetch(env, "/recovery", page(args, 7));
    case "get_sleeps":
      return whoopFetch(env, "/activity/sleep", page(args, 7));
    case "get_workouts":
      return whoopFetch(env, "/activity/workout", page(args, 10));
    case "get_cycles":
      return whoopFetch(env, "/cycle", page(args, 7));
    case "get_whoop_summary": {
      const days = Math.min(Math.max(Number(args.days) || 3, 1), 14);
      const start = new Date(Date.now() - days * 86400 * 1000).toISOString();
      // Warm the token once so the parallel calls below never race for a refresh.
      await getValidAccessToken(env);
      const soft = (p) => p.catch((e) => ({ error: e.message }));
      const [prof, recoveries, sleeps, cycles, workouts] = await Promise.all([
        soft(getProfileCached(env)),
        soft(whoopFetch(env, "/recovery", { limit: Math.min(days + 1, 25), start })),
        soft(whoopFetch(env, "/activity/sleep", { limit: Math.min(days * 2, 25), start })),
        soft(whoopFetch(env, "/cycle", { limit: Math.min(days + 1, 25), start })),
        soft(whoopFetch(env, "/activity/workout", { limit: 10, start })),
      ]);
      return {
        generated_at: new Date().toISOString(),
        period_days: days,
        profile: prof.profile ?? prof,
        body_measurements: prof.body_measurements ?? null,
        recoveries: recoveries.records || recoveries,
        sleeps: sleeps.records || sleeps,
        cycles: cycles.records || cycles,
        workouts: workouts.records || workouts,
      };
    }
    default:
      throw Object.assign(new Error(`Unknown MCP tool: ${name}`), { rpcCode: -32602 });
  }
}

/* ───────────────────────── MCP JSON-RPC ───────────────────────── */

export async function handleJsonRpcMessage(env, msg) {
  if (!msg || typeof msg !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  const { id, method, params } = msg;
  if (id === undefined || id === null) return null; // notification

  try {
    switch (method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion || "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "whoop-mcp-cloudflare", version: SERVER_VERSION },
            instructions:
              "Personal WHOOP data (recovery, HRV, sleep, strain, workouts). Use get_whoop_summary for a quick daily overview, and the individual tools with start/end and nextToken for longer periods.",
          },
        };
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
      case "tools/call": {
        try {
          const data = await executeTool(env, params?.name, params?.arguments || {});
          return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }] } };
        } catch (err) {
          if (err.rpcCode) return { jsonrpc: "2.0", id, error: { code: err.rpcCode, message: err.message } };
          return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `Error: ${err.message}` }] } };
        }
      }
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };
      default:
        return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (err) {
    return { jsonrpc: "2.0", id, error: { code: -32603, message: err.message || "Internal error" } };
  }
}

/* ───────────────────────── Access control ───────────────────────── */

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const mcpConfigured = (env) => Boolean(env.MCP_PATH_TOKEN || env.MCP_API_KEY);
const adminKey = (env) => env.ADMIN_TOKEN || env.MCP_PATH_TOKEN || env.MCP_API_KEY || "";

/** True when this request may use the MCP endpoint. Fails closed when no token is configured. */
export function mcpAllowed(request, env, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (env.MCP_PATH_TOKEN && parts.length === 2 && parts[0] === "mcp" && safeEqual(parts[1], env.MCP_PATH_TOKEN)) return true;
  if (env.MCP_API_KEY && (url.pathname === "/mcp" || url.pathname === "/")) {
    const auth = request.headers.get("Authorization") || "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (safeEqual(url.searchParams.get("key") || "", env.MCP_API_KEY) || safeEqual(bearer, env.MCP_API_KEY)) return true;
  }
  return false;
}

/** True when the request carries the admin key (?key=... or Authorization: Bearer ...). */
export function adminAllowed(request, env, url) {
  const key = adminKey(env);
  if (!key) return false;
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return safeEqual(url.searchParams.get("key") || "", key) || safeEqual(bearer, key);
}

const isMcpPath = (p) => p === "/mcp" || p === "/" || /^\/mcp\/[^/]+$/.test(p);

const NOT_CONFIGURED =
  "This server is not configured yet. Set MCP_PATH_TOKEN (or MCP_API_KEY) as a Worker secret: npx wrangler secret put MCP_PATH_TOKEN";

/* ───────────────────────── Worker ───────────────────────── */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    const origin = url.origin;

    /* Start of the WHOOP OAuth flow: only the owner (admin key) may connect an account. */
    if (url.pathname === "/auth") {
      if (!adminKey(env)) return textResponse(NOT_CONFIGURED, 503);
      if (!adminAllowed(request, env, url)) return textResponse("Unauthorized. Open /setup?key=<your admin key>.", 401);
      if (!env.WHOOP_CLIENT_ID || !env.WHOOP_CLIENT_SECRET) return textResponse("WHOOP_CLIENT_ID or WHOOP_CLIENT_SECRET is missing (Worker settings, Variables and Secrets).", 500);
      if (!env.WHOOP_KV) return textResponse("The WHOOP_KV namespace is not bound. It is required to store tokens and to verify the OAuth state.", 500);
      const state = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      await env.WHOOP_KV.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
      const authUrl = new URL(WHOOP_AUTH_URL);
      authUrl.searchParams.set("client_id", env.WHOOP_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", `${origin}/callback`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", SCOPES);
      authUrl.searchParams.set("state", state);
      return new Response(null, { status: 302, headers: { Location: authUrl.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }

    /* OAuth callback: accepts only a single use state that an authorised /auth request created. */
    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      const state = url.searchParams.get("state") || "";
      if (error) return htmlPage("WHOOP OAuth error", `<h1>WHOOP OAuth error</h1><p>${escapeHtml(error)}</p>`, 400);
      if (!env.WHOOP_KV) return textResponse("The WHOOP_KV namespace is not bound.", 500);
      if (!state || !(await env.WHOOP_KV.get(`oauth_state:${state}`))) return textResponse("Invalid or expired OAuth state. Start again from /setup.", 400);
      await env.WHOOP_KV.delete(`oauth_state:${state}`);
      if (!code) return textResponse("Missing 'code' parameter.", 400);
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: env.WHOOP_CLIENT_ID,
        client_secret: env.WHOOP_CLIENT_SECRET,
        redirect_uri: `${origin}/callback`,
      });
      const resp = await fetchT(WHOOP_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
      if (!resp.ok) return htmlPage("WHOOP MCP", `<h1>Token exchange failed (${resp.status})</h1><p>${escapeHtml((await resp.text()).slice(0, 300))}</p>`, 500);
      await saveTokens(env, await resp.json());
      memProfile = null;
      return htmlPage(
        "WHOOP MCP connected",
        `<h1>WHOOP account connected</h1><p>Tokens are stored in Cloudflare KV (<code>WHOOP_KV</code>) and refresh automatically. You can close this page.</p>`
      );
    }

    /* MCP endpoint */
    if (request.method === "POST" && isMcpPath(url.pathname)) {
      if (!mcpConfigured(env)) return jsonResponse({ error: NOT_CONFIGURED }, 503);
      if (!mcpAllowed(request, env, url)) return jsonResponse({ error: "Unauthorized" }, 401);
      let payload;
      try {
        payload = await request.json();
      } catch (_) {
        return jsonResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
      }
      if (Array.isArray(payload)) {
        const responses = (await Promise.all(payload.map((m) => handleJsonRpcMessage(env, m)))).filter(Boolean);
        return responses.length ? jsonResponse(responses) : new Response(null, { status: 202, headers: CORS_HEADERS });
      }
      const response = await handleJsonRpcMessage(env, payload);
      return response ? jsonResponse(response) : new Response(null, { status: 202, headers: CORS_HEADERS });
    }

    /* Owner only setup and status page */
    if (request.method === "GET" && url.pathname === "/setup") {
      if (!adminKey(env)) return textResponse(NOT_CONFIGURED, 503);
      if (!adminAllowed(request, env, url)) return textResponse("Unauthorized. Add ?key=<your admin key>.", 401);
      const tokens = await getStoredTokens(env).catch(() => null);
      const hasClient = Boolean(env.WHOOP_CLIENT_ID && env.WHOOP_CLIENT_SECRET);
      const isConnected = Boolean(tokens && (tokens.access_token || tokens.refresh_token));
      const authHref = `/auth?key=${encodeURIComponent(url.searchParams.get("key") || "")}`;
      return htmlPage(
        "WHOOP MCP setup",
        `<h1>WHOOP MCP</h1><div class="card"><h3>Status</h3><ul>
<li><strong>WHOOP client ID and secret:</strong> ${hasClient ? "✅" : "❌ missing"}</li>
<li><strong>WHOOP_KV:</strong> ${env.WHOOP_KV ? "✅" : "❌ not bound"}</li>
<li><strong>WHOOP account:</strong> ${isConnected ? "✅ connected" : "❌ not connected"}</li>
<li><strong>MCP endpoint protection:</strong> ${mcpConfigured(env) ? "✅ on" : "❌ off (endpoint refuses all requests)"}</li></ul>
<p>Redirect URI for the WHOOP Developer Dashboard: <code>${escapeHtml(origin)}/callback</code></p>
<p><a class="btn" href="${escapeHtml(authHref)}">${isConnected ? "Reconnect" : "Connect"} WHOOP account</a></p></div>`
      );
    }

    /* Public root: reveals nothing about the configuration */
    if (request.method === "GET" && url.pathname === "/") {
      return htmlPage("WHOOP MCP", `<h1>WHOOP MCP</h1><p>This is a private MCP server. The owner manages it at <code>/setup</code>.</p>`);
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },
};
