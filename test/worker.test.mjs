// Run with: npm test   (Node 20+, no dependencies)
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { MCP_TOOLS, handleJsonRpcMessage } from "../src/index.js";

const BASE = "https://whoop.example.workers.dev";
const TOKEN = "test-path-token-0123456789abcdef";

function memoryKV() {
  const m = new Map();
  return {
    store: m,
    async get(k, opts) {
      const v = m.get(k);
      if (v === undefined) return null;
      return opts?.type === "json" ? JSON.parse(v) : v;
    },
    async put(k, v) {
      m.set(k, v);
    },
    async delete(k) {
      m.delete(k);
    },
  };
}

const env = (extra = {}) => ({ WHOOP_CLIENT_ID: "cid", WHOOP_CLIENT_SECRET: "secret", WHOOP_KV: memoryKV(), MCP_PATH_TOKEN: TOKEN, ...extra });
const call = (path, init, e) => worker.fetch(new Request(BASE + path, init), e);
const rpc = (body) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

test("MCP endpoint fails closed when no token is configured", async () => {
  const r = await call("/mcp", rpc(LIST), env({ MCP_PATH_TOKEN: undefined }));
  assert.equal(r.status, 503);
});

test("MCP endpoint rejects requests without the path token", async () => {
  assert.equal((await call("/mcp", rpc(LIST), env())).status, 401);
  assert.equal((await call("/mcp/wrong-token", rpc(LIST), env())).status, 401);
  assert.equal((await call("/", rpc(LIST), env())).status, 401);
});

test("MCP endpoint answers with the correct path token", async () => {
  const r = await call(`/mcp/${TOKEN}`, rpc(LIST), env());
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.result.tools.length, 6);
});

test("MCP_API_KEY works as a bearer token", async () => {
  const e = env({ MCP_PATH_TOKEN: undefined, MCP_API_KEY: "k".repeat(32) });
  const ok = await call("/mcp", { ...rpc(LIST), headers: { "Content-Type": "application/json", Authorization: "Bearer " + "k".repeat(32) } }, e);
  assert.equal(ok.status, 200);
  const bad = await call("/mcp", { ...rpc(LIST), headers: { "Content-Type": "application/json", Authorization: "Bearer nope" } }, e);
  assert.equal(bad.status, 401);
});

test("/auth refuses anyone without the admin key", async () => {
  const e = env();
  const r = await call("/auth", {}, e);
  assert.equal(r.status, 401);
  assert.equal(e.WHOOP_KV.store.size, 0, "no OAuth state may be created");
});

test("/auth with the admin key redirects to WHOOP and stores a single use state", async () => {
  const e = env();
  const r = await call(`/auth?key=${TOKEN}`, {}, e);
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("Location"));
  assert.equal(loc.origin, "https://api.prod.whoop.com");
  const state = loc.searchParams.get("state");
  assert.ok(state && state.length >= 64);
  assert.equal(await e.WHOOP_KV.get(`oauth_state:${state}`), "1");
});

test("/auth refuses when no admin key is configured", async () => {
  assert.equal((await call("/auth", {}, env({ MCP_PATH_TOKEN: undefined }))).status, 503);
});

test("/callback rejects an unknown state without touching WHOOP", async () => {
  const r = await call("/callback?code=abc&state=forged", {}, env());
  assert.equal(r.status, 400);
});

test("/setup needs the admin key, the public root reveals no status", async () => {
  assert.equal((await call("/setup", {}, env())).status, 401);
  const ok = await call(`/setup?key=${TOKEN}`, {}, env());
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Referrer-Policy"), "no-referrer");
  const root = await (await call("/", {}, env())).text();
  assert.doesNotMatch(root, /connected|KV|client/i);
});

test("every tool declares all four annotation hints as booleans", () => {
  for (const t of MCP_TOOLS) {
    for (const h of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof t.annotations?.[h], "boolean", `${t.name}.${h}`);
    }
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
  }
});

test("unknown tool returns a JSON-RPC error", async () => {
  const r = await handleJsonRpcMessage({}, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "nope" } });
  assert.equal(r.error.code, -32602);
});
