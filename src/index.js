/**
 * WHOOP MCP  |  Cloudflare Worker (single file, zero dependencies)
 *
 * Bindings / secrets:
 *   WHOOP_CLIENT_ID, WHOOP_CLIENT_SECRET   WHOOP developer app
 *   WHOOP_KV                               KV namespace for OAuth tokens (+ short lived OAuth state, profile cache)
 *   MCP_PATH_TOKEN  (optional)             if set, the MCP endpoint is ONLY https://<worker>/mcp/<MCP_PATH_TOKEN>
 *   MCP_API_KEY     (optional)             if set, /mcp also accepts ?key=<MCP_API_KEY> or "Authorization: Bearer <MCP_API_KEY>"
 *   If neither is set, /mcp stays open (old behaviour). Setting one of them is strongly recommended.
 *
 * v2.0.0 performance changes:
 *   - access token kept in memory per isolate; KV is read once instead of on every WHOOP call
 *   - token refresh is single flight: parallel calls (summary = 6 calls) share one refresh,
 *     which also prevents rotating refresh tokens from invalidating each other
 *   - profile and body measurements cached for 6 h (they practically never change)
 *   - compact JSON output, trimmed records in the summary, hard timeouts on every request
 *   - OAuth state is now verified, refresh token is never printed in HTML
 */

const WHOOP_AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const WHOOP_TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const WHOOP_API_BASE = "https://api.prod.whoop.com/developer/v2";
const SERVER_VERSION = "2.0.0";
const SCOPES = ["offline", "read:recovery", "read:cycles", "read:workout", "read:sleep", "read:profile", "read:body_measurement"].join(" ");
const PROFILE_TTL_MS = 6 * 60 * 60 * 1000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id, Accept",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

const pageProps = (defLimit) => ({
  limit: { type: "number", description: `Število zapisov (1–25, privzeto ${defLimit}).` },
  start: { type: "string", description: "Začetni čas v ISO 8601 formatu (npr. 2026-10-01T00:00:00Z)." },
  end: { type: "string", description: "Končni čas v ISO 8601 formatu (npr. 2026-10-26T23:59:59Z)." },
  nextToken: { type: "string", description: "Žeton za naslednjo stran rezultatov (paginacija)." },
});

const MCP_TOOLS = [
  {
    name: "get_whoop_summary",
    description:
      "Pridobi celoten pregled zadnjih Whoop podatkov (profil, zadnja regeneracija/Recovery, zadnje spanje/Sleep, zadnji cikel/Strain in zadnji treningi/Workouts).",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "Število preteklih dni za vključitev (privzeto 3, največ 14)." } } },
  },
  {
    name: "get_profile",
    description: "Pridobi osnovni uporabniški profil Whoop (ime, priimek, e-pošta, user_id) in telesne meritve (višina, teža, max srčni utrip).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "get_recoveries",
    description: "Pridobi podatke o regeneraciji (Recovery score, HRV rmssd, srčni utrip v mirovanju RHR, SpO2, temperatura kože) za izbrano obdobje.",
    inputSchema: { type: "object", properties: pageProps(7) },
  },
  {
    name: "get_sleeps",
    description: "Pridobi podatke o spanju (učinkovitost spanja, faze spanja: lahki/globoki SWS/REM, motnje, dihalna frekvenca, potrebe po spanju).",
    inputSchema: { type: "object", properties: pageProps(7) },
  },
  {
    name: "get_workouts",
    description:
      "Pridobi podatke o športnih aktivnostih / treningih (vrsta športa, Strain, povprečni in max srčni utrip, porabljene kalorije/kilojouli, cone srčnega utripa).",
    inputSchema: { type: "object", properties: pageProps(10) },
  },
  {
    name: "get_cycles",
    description: "Pridobi fiziološke dnevne cikle (dnevni Strain, kilojouli, povprečni in max srčni utrip čez dan).",
    inputSchema: { type: "object", properties: pageProps(7) },
  },
];

/* ───────────────────────── HTTP helpers ───────────────────────── */

const fetchT = (url, init = {}, ms = 10000) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) });

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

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
    throw new Error(`Napaka pri osveževanju Whoop žetona (${resp.status}): ${errText}`);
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
  if (!tokens) throw new Error("Whoop račun še ni povezan. Odpri URL tega Cloudflare Workerja (/auth) v brskalniku in se prijavi v Whoop.");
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
    if (!resp.ok) throw new Error(`Whoop API napaka (${resp.status}) na ${path}: ${(await resp.text()).slice(0, 300)}`);
    return resp.json();
  }
  throw new Error(`Whoop API ni dosegljiv na ${path}.`);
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
      throw Object.assign(new Error(`Neznano MCP orodje: ${name}`), { rpcCode: -32602 });
  }
}

/* ───────────────────────── MCP JSON-RPC ───────────────────────── */

async function handleJsonRpcMessage(env, msg) {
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
              "Osebni WHOOP podatki (Recovery, HRV, spanje, Strain, treningi). Za hiter dnevni pregled uporabi get_whoop_summary, za daljša obdobja posamezna orodja s start/end in nextToken.",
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
          return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: `Napaka: ${err.message}` }] } };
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

/* ───────────────────────── Auth for the MCP endpoint ───────────────────────── */

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Returns true when this request may use the MCP endpoint. */
function mcpAllowed(request, env, url) {
  const parts = url.pathname.split("/").filter(Boolean);
  if (env.MCP_PATH_TOKEN) {
    if (parts.length === 2 && parts[0] === "mcp" && safeEqual(parts[1], env.MCP_PATH_TOKEN)) return true;
  }
  if (env.MCP_API_KEY && (url.pathname === "/mcp" || url.pathname === "/")) {
    const auth = request.headers.get("Authorization") || "";
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    if (safeEqual(url.searchParams.get("key") || "", env.MCP_API_KEY) || safeEqual(bearer, env.MCP_API_KEY)) return true;
  }
  if (!env.MCP_PATH_TOKEN && !env.MCP_API_KEY) return url.pathname === "/mcp" || url.pathname === "/";
  return false;
}

const isMcpPath = (p) => p === "/mcp" || p === "/" || /^\/mcp\/[^/]+$/.test(p);

/* ───────────────────────── Worker ───────────────────────── */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    const url = new URL(request.url);
    const origin = url.origin;

    if (url.pathname === "/auth") {
      if (!env.WHOOP_CLIENT_ID) return new Response("Manjka WHOOP_CLIENT_ID v Cloudflare Worker spremenljivkah (Settings -> Variables and Secrets).", { status: 500 });
      const state = crypto.randomUUID().replace(/-/g, "");
      if (env.WHOOP_KV) await env.WHOOP_KV.put(`oauth_state:${state}`, "1", { expirationTtl: 600 });
      const authUrl = new URL(WHOOP_AUTH_URL);
      authUrl.searchParams.set("client_id", env.WHOOP_CLIENT_ID);
      authUrl.searchParams.set("redirect_uri", `${origin}/callback`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", SCOPES);
      authUrl.searchParams.set("state", state);
      return Response.redirect(authUrl.toString(), 302);
    }

    if (url.pathname === "/callback") {
      const code = url.searchParams.get("code");
      const error = url.searchParams.get("error");
      const state = url.searchParams.get("state") || "";
      if (error) return new Response(`Whoop OAuth napaka: ${escapeHtml(error)}`, { status: 400 });
      if (!code) return new Response("Manjka parameter 'code'.", { status: 400 });
      if (env.WHOOP_KV) {
        const ok = state && (await env.WHOOP_KV.get(`oauth_state:${state}`));
        if (!ok) return new Response("Neveljaven ali potekel OAuth state. Začni znova na /auth.", { status: 400 });
        await env.WHOOP_KV.delete(`oauth_state:${state}`);
      }
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: env.WHOOP_CLIENT_ID,
        client_secret: env.WHOOP_CLIENT_SECRET,
        redirect_uri: `${origin}/callback`,
      });
      const resp = await fetchT(WHOOP_TOKEN_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() });
      if (!resp.ok) return new Response(`Napaka pri menjavi kode za žeton (${resp.status}): ${escapeHtml((await resp.text()).slice(0, 300))}`, { status: 500 });
      await saveTokens(env, await resp.json());
      memProfile = null;
      const kvNote = env.WHOOP_KV
        ? `<p style="color:#16a34a;font-weight:600;">✅ Žetoni so varno shranjeni v Cloudflare KV (<code>WHOOP_KV</code>) in se samodejno osvežujejo.</p>`
        : `<p style="color:#d97706;font-weight:600;">⚠️ <code>WHOOP_KV</code> ni povezan, zato se žetoni ne bodo ohranili. Poveži KV namespace z imenom <code>WHOOP_KV</code>.</p>`;
      return new Response(
        `<!DOCTYPE html><html lang="sl"><head><meta charset="utf-8"><title>Whoop MCP povezan</title></head>
<body style="font-family:system-ui,sans-serif;max-width:680px;margin:40px auto;padding:20px;line-height:1.6;">
<h1>🎉 Whoop račun je uspešno povezan!</h1>${kvNote}<p><a href="/">← Nazaj</a></p></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    if (request.method === "POST" && isMcpPath(url.pathname)) {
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

    if (request.method === "GET" && url.pathname === "/") {
      const tokens = await getStoredTokens(env).catch(() => null);
      const hasClient = Boolean(env.WHOOP_CLIENT_ID && env.WHOOP_CLIENT_SECRET);
      const hasKv = Boolean(env.WHOOP_KV);
      const isConnected = Boolean(tokens && (tokens.access_token || tokens.refresh_token));
      const locked = Boolean(env.MCP_PATH_TOKEN || env.MCP_API_KEY);
      return new Response(
        `<!DOCTYPE html><html lang="sl"><head><meta charset="utf-8"><title>Whoop MCP</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;color:#0f172a;line-height:1.6}
.card{border:1px solid #e2e8f0;border-radius:14px;padding:20px;margin-bottom:20px}.btn{display:inline-block;background:#2563eb;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600}code{background:#f1f5f9;padding:2px 6px;border-radius:4px}</style></head>
<body><h1>Whoop MCP</h1><div class="card"><h3>Stanje</h3><ul>
<li><strong>WHOOP_CLIENT_ID in SECRET:</strong> ${hasClient ? "✅" : "❌ manjka"}</li>
<li><strong>WHOOP_KV:</strong> ${hasKv ? "✅" : "⚠️ ni povezan"}</li>
<li><strong>Whoop OAuth:</strong> ${isConnected ? "✅ povezano" : "❌ še ni povezano"}</li>
<li><strong>Zaščita MCP endpointa:</strong> ${locked ? "✅ vklopljena" : "⚠️ izklopljena (endpoint je javen)"}</li></ul>
<p>Redirect URI v Whoop Developer Dashboard: <code>${escapeHtml(origin)}/callback</code></p>
<p><a class="btn" href="/auth">Poveži Whoop račun</a></p></div></body></html>`,
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }

    return new Response("Not Found", { status: 404, headers: CORS_HEADERS });
  },
};
