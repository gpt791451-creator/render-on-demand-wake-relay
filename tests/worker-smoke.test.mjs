import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, "../src/index.js"), "utf8");
const wranglerConfig = readFileSync(resolve(here, "../wrangler.toml"), "utf8");
const origin = "https://worker-smoke.test";

function loadWorker({ fetchImpl = async () => {
  throw new Error("Unexpected outbound fetch in this test");
} } = {}) {
  let code = source.replace(/^import \{ DurableObject \} from "cloudflare:workers";\s*/m, "");
  assert.notEqual(code, source, "DurableObject import must be found");
  code = code.replace(/export class OAuthState/g, "class OAuthState");
  code = code.replace(/export default\s*\{/, "const worker = {");
  assert.match(code, /const worker = \{/);
  code += "\nreturn { worker, OAuthState };";
  class TestDurableObject {
    constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  }
  return new Function("fetch", "DurableObject", code)(fetchImpl, TestDurableObject);
}

function cursor(rows = []) {
  return { toArray: () => rows };
}
class MemorySql {
  constructor() {
    this.codes = new Map();
    this.families = new Map();
    this.refresh = new Map();
  }
  exec(query, ...args) {
    const q = query.replace(/\s+/g, " ").trim().toLowerCase();
    if (q.startsWith("create table") || q.startsWith("create index")) return cursor();
    if (q === "delete from consumed_codes where expires_at <= ?") {
      for (const [key, value] of this.codes) if (value.expires_at <= args[0]) this.codes.delete(key);
      return cursor();
    }
    if (q.startsWith("insert or ignore into consumed_codes")) {
      const [hash, expires] = args;
      if (this.codes.has(hash)) return cursor();
      this.codes.set(hash, { expires_at: expires });
      return cursor([{ jti_hash: hash }]);
    }
    if (q === "delete from refresh_tokens where expires_at <= ?") {
      for (const [key, value] of this.refresh) if (value.expires_at <= args[0]) this.refresh.delete(key);
      return cursor();
    }
    if (q.startsWith("delete from token_families where family_id not in")) {
      const referenced = new Set([...this.refresh.values()].map(x => x.family_id));
      for (const key of this.families.keys()) if (!referenced.has(key)) this.families.delete(key);
      return cursor();
    }
    if (q.startsWith("insert into token_families")) {
      const [family_id, client_id, scope, created_at] = args;
      if (this.families.has(family_id)) throw new Error("duplicate family");
      this.families.set(family_id, { family_id, client_id, scope, created_at, revoked_at: null });
      return cursor();
    }
    if (q.startsWith("insert into refresh_tokens") && q.includes("values")) {
      const [jti_hash, family_id, expires_at] = args;
      this.refresh.set(jti_hash, { jti_hash, family_id, expires_at, consumed_at: null });
      return cursor();
    }
    if (q.startsWith("select r.expires_at as token_expires_at")) {
      const row = this.refresh.get(args[0]);
      if (!row) return cursor();
      const family = this.families.get(row.family_id);
      if (!family) return cursor();
      return cursor([{
        token_expires_at: row.expires_at,
        consumed_at: row.consumed_at,
        family_id: family.family_id,
        client_id: family.client_id,
        scope: family.scope,
        revoked_at: family.revoked_at
      }]);
    }
    if (q.startsWith("update token_families set revoked_at")) {
      const [when, familyId] = args;
      const family = this.families.get(familyId);
      if (family && family.revoked_at === null) family.revoked_at = when;
      return cursor();
    }
    if (q.startsWith("update refresh_tokens set consumed_at")) {
      const [when, hash] = args;
      const row = this.refresh.get(hash);
      if (!row || row.consumed_at !== null) return cursor();
      row.consumed_at = when;
      return cursor([{ jti_hash: hash }]);
    }
    if (q.startsWith("insert into refresh_tokens") && q.includes("select")) {
      const [hash, expires, familyId] = args;
      const family = this.families.get(familyId);
      if (!family || family.revoked_at !== null) return cursor();
      this.refresh.set(hash, { jti_hash: hash, family_id: familyId, expires_at: expires, consumed_at: null });
      return cursor([{ jti_hash: hash }]);
    }
    if (q.startsWith("select family_id from token_families")) {
      const family = this.families.get(args[0]);
      return cursor(family && family.revoked_at === null ? [{ family_id: family.family_id }] : []);
    }
    throw new Error("Unexpected SQL in test double: " + q);
  }
}
function makeContext(OAuthState) {
  const storage = {
    sql: new MemorySql(),
    transactionSync(callback) { return callback(); }
  };
  const state = new OAuthState({ storage }, {});
  return {
    state,
    ctx: {
      exports: {
        OAuthState: {
          getByName(name) {
            assert.equal(name, "oauth-state");
            return state;
          }
        }
      }
    }
  };
}
async function request(worker, path, { method = "GET", body, headers = {}, env = {}, ctx } = {}) {
  return worker.fetch(new Request(origin + path, {
    method,
    headers,
    ...(body === undefined ? {} : { body })
  }), env, ctx);
}
async function rpc(worker, payload, env = {}, ctx, bearerToken) {
  return request(worker, "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearerToken ? { Authorization: "Bearer " + bearerToken } : {})
    },
    body: JSON.stringify(payload),
    env,
    ctx
  });
}
function oauthEnv() {
  return {
    OAUTH_PASSWORD: "TEST_ONLY_OAUTH_PASSWORD_0123456789",
    JWT_SIGNING_KEY: "TEST_ONLY_JWT_SIGNING_KEY_9876543210",
    CRON_JOB_ORG_API_KEY: "TEST_ONLY_CRON_API_KEY"
  };
}

function termuxEnv(binding, token = "TEST_ONLY_TERMUX_ADAPTER_TOKEN_0123456789") {
  return {
    ...oauthEnv(),
    TERMUX_STATUS: binding,
    TERMUX_ADAPTER_TOKEN: token
  };
}
async function issueAuthorizationCode(worker, env, ctx, clientId = "smoke-oauth-client") {
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const verifier = "smoke-verifier-value-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challengeB64 = btoa(String.fromCharCode(...new Uint8Array(challenge)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const form = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "smoke-state",
    scope: "wake",
    resource: origin,
    code_challenge: challengeB64,
    code_challenge_method: "S256",
    password: env.OAUTH_PASSWORD
  });
  const authorize = await request(worker, "/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    env,
    ctx
  });
  assert.equal(authorize.status, 200);
  const html = await authorize.text();
  const href = html.match(/href="([^"]+)"/)?.[1]?.replace(/&amp;/g, "&");
  assert.ok(href);
  const code = new URL(href).searchParams.get("code");
  assert.ok(code);
  return { code, verifier, clientId, redirectUri };
}
async function exchangeCode(worker, env, ctx, issued) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: issued.clientId,
    redirect_uri: issued.redirectUri,
    code: issued.code,
    code_verifier: issued.verifier,
    resource: origin
  });
  return request(worker, "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    env,
    ctx
  });
}
async function refreshToken(worker, env, ctx, clientId, token) {
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: token,
    resource: origin
  });
  return request(worker, "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    env,
    ctx
  });
}

test("Wrangler config declares an isolated SQLite Durable Object for OAuth state", () => {
  assert.match(wranglerConfig, /^name = "render-on-demand-wake-relay"$/m);
  assert.ok(wranglerConfig.includes('main = "src/index.js"'));
  assert.ok(wranglerConfig.includes("[previews.vars]"));
  assert.match(wranglerConfig, /OAUTH_STATE_PROBE\s*=\s*"true"/);
  assert.match(wranglerConfig, /new_sqlite_classes\s*=\s*\[\s*"OAuthState"\s*\]/);
});

test("Worker source no longer uses the shared legacy OAuth secret", () => {
  assert.doesNotMatch(source, /RELAY_ACCESS_TOKEN/);
  assert.match(source, /OAUTH_PASSWORD/);
  assert.match(source, /JWT_SIGNING_KEY/);
});

test("migration Worker contains no Render wake dependency or scheduled trigger", () => {
  assert.doesNotMatch(source, /wake_render|wakeRender|RENDER_HEALTH_URL|render\.com/i);
  assert.doesNotMatch(wranglerConfig, /cron_triggers|\[triggers\]|crons\s*=/i);
});

test("health endpoint reports OAuth state and migration version", async () => {
  const { worker } = loadWorker();
  const response = await request(worker, "/health");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "ok");
  assert.equal(body.version, "1.5.0");
  assert.equal(body.oauthState, "configured");
  assert.equal(body.tokenRotation, true);
  assert.equal(body.termuxBackend, "not_configured");
  assert.deepEqual(body.features, ["cron_list_jobs", "cron_get_job", "cron_get_history", "ping"]);
});

test("Preview health probes the actual OAuth Durable Object and fails closed", async () => {
  const { worker, OAuthState } = loadWorker();
  const { ctx } = makeContext(OAuthState);
  const ready = await request(worker, "/health", { env: { OAUTH_STATE_PROBE: "true" }, ctx });
  assert.equal(ready.status, 200);
  assert.equal((await ready.json()).oauthState, "ready");
  const unavailable = await request(worker, "/health", { env: { OAUTH_STATE_PROBE: "true" } });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).oauthState, "unavailable");
});

test("MCP initialize negotiates the expected protocol", async () => {
  const { worker } = loadWorker();
  const response = await rpc(worker, {
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "worker-smoke-test", version: "1.0.0" } }
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.protocolVersion, "2025-06-18");
  assert.equal(body.result.serverInfo.version, "1.5.0");
});

test("tools/list exposes only the four retained MCP tools", async () => {
  const { worker } = loadWorker();
  const response = await rpc(worker, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.result.tools.map(tool => tool.name), ["ping", "cron_list_jobs", "cron_get_job", "cron_get_history"]);
  assert.equal(JSON.stringify(body).includes("wake_render"), false);
});


test("Termux server_status is listed only when a VPC binding and separate internal token are configured", async () => {
  const { worker } = loadWorker();
  const plainEnv = oauthEnv();
  const plain = await rpc(worker, { jsonrpc: "2.0", id: 30, method: "tools/list", params: {} }, plainEnv);
  assert.deepEqual((await plain.json()).result.tools.map(tool => tool.name), [
    "ping", "cron_list_jobs", "cron_get_job", "cron_get_history"
  ]);

  const binding = { fetch: async () => new Response("{}") };
  const missingToken = await rpc(worker, { jsonrpc: "2.0", id: 31, method: "tools/list", params: {} }, {
    ...plainEnv, TERMUX_STATUS: binding
  });
  assert.equal((await missingToken.json()).result.tools.some(tool => tool.name === "server_status"), false);

  const reusedSecret = await rpc(worker, { jsonrpc: "2.0", id: 32, method: "tools/list", params: {} }, {
    ...plainEnv, TERMUX_STATUS: binding, TERMUX_ADAPTER_TOKEN: plainEnv.JWT_SIGNING_KEY
  });
  assert.equal((await reusedSecret.json()).result.tools.some(tool => tool.name === "server_status"), false);

  const ready = await rpc(worker, { jsonrpc: "2.0", id: 33, method: "tools/list", params: {} }, termuxEnv(binding));
  assert.deepEqual((await ready.json()).result.tools.map(tool => tool.name), [
    "ping", "cron_list_jobs", "cron_get_job", "cron_get_history", "server_status"
  ]);

  const health = await request(worker, "/health", { env: termuxEnv(binding) });
  const healthBody = await health.json();
  assert.equal(healthBody.termuxBackend, "ready");
  assert.equal(healthBody.features.includes("server_status"), true);
});

test("Termux server_status calls the private VPC binding with a separate token and sanitizes the response", async () => {
  let seen;
  const binding = {
    async fetch(privateRequest) {
      const payload = await privateRequest.json();
      seen = {
        url: privateRequest.url,
        method: privateRequest.method,
        authorization: privateRequest.headers.get("Authorization"),
        protocol: privateRequest.headers.get("MCP-Protocol-Version"),
        accept: privateRequest.headers.get("Accept"),
        payload
      };
      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: payload.id,
        result: {
          content: [{ type: "text", text: "Workspace online: 2026-12-01T01:02:03.123456" }],
          isError: false
        }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  };
  const { worker, OAuthState } = loadWorker();
  const { ctx } = makeContext(OAuthState);
  const env = termuxEnv(binding);
  const issued = await issueAuthorizationCode(worker, env, ctx, "termux-vpc-client");
  const tokenResponse = await exchangeCode(worker, env, ctx, issued);
  assert.equal(tokenResponse.status, 200);
  const accessToken = (await tokenResponse.json()).access_token;

  const unauthenticated = await rpc(worker, {
    jsonrpc: "2.0", id: 34, method: "tools/call",
    params: { name: "server_status", arguments: {} }
  }, env, ctx);
  assert.equal(unauthenticated.status, 401);
  assert.equal(seen, undefined);

  const response = await rpc(worker, {
    jsonrpc: "2.0", id: 35, method: "tools/call",
    params: { name: "server_status", arguments: {} }
  }, env, ctx, accessToken);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.isError, false);
  assert.deepEqual(body.result.structuredContent, {
    status: "ok", service: "termux-mcp", timestamp: "2026-12-01T01:02:03.123456"
  });
  assert.equal(seen.url, "http://termux-status.internal/mcp");
  assert.equal(seen.method, "POST");
  assert.equal(seen.authorization, "Bearer TEST_ONLY_TERMUX_ADAPTER_TOKEN_0123456789");
  assert.equal(seen.protocol, "2025-06-18");
  assert.match(seen.accept, /application\/json/);
  assert.match(seen.accept, /text\/event-stream/);
  assert.equal(seen.payload.method, "tools/call");
  assert.equal(seen.payload.params.name, "server_status");
  assert.deepEqual(seen.payload.params.arguments, {});
  assert.equal(JSON.stringify(body).includes("TEST_ONLY_TERMUX_ADAPTER_TOKEN"), false);
});

test("Termux server_status rejects arguments before making a VPC request", async () => {
  let calls = 0;
  const binding = { fetch: async () => { calls++; throw new Error("should not be called"); } };
  const { worker, OAuthState } = loadWorker();
  const { ctx } = makeContext(OAuthState);
  const env = termuxEnv(binding);
  const issued = await issueAuthorizationCode(worker, env, ctx, "termux-args-client");
  const tokens = await (await exchangeCode(worker, env, ctx, issued)).json();
  const response = await rpc(worker, {
    jsonrpc: "2.0", id: 36, method: "tools/call",
    params: { name: "server_status", arguments: { unexpected: true } }
  }, env, ctx, tokens.access_token);
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent.code, "INVALID_TERMUX_ARGUMENTS");
  assert.equal(calls, 0);
});

test("Termux server_status fails closed on malformed backend output", async () => {
  const binding = {
    async fetch(privateRequest) {
      const payload = await privateRequest.json();
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: payload.id,
        result: { content: [{ type: "text", text: "Workspace online: not-a-timestamp" }], isError: false }
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
  };
  const { worker, OAuthState } = loadWorker();
  const { ctx } = makeContext(OAuthState);
  const env = termuxEnv(binding);
  const issued = await issueAuthorizationCode(worker, env, ctx, "termux-invalid-response-client");
  const tokens = await (await exchangeCode(worker, env, ctx, issued)).json();
  const response = await rpc(worker, {
    jsonrpc: "2.0", id: 37, method: "tools/call",
    params: { name: "server_status", arguments: {} }
  }, env, ctx, tokens.access_token);
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent.code, "TERMUX_BACKEND_INVALID_RESPONSE");
  assert.doesNotMatch(JSON.stringify(body), /not-a-timestamp/);
});

test("Termux server_status is not callable when the Preview VPC binding is absent", async () => {
  const { worker, OAuthState } = loadWorker();
  const { ctx } = makeContext(OAuthState);
  const env = oauthEnv();
  const issued = await issueAuthorizationCode(worker, env, ctx, "termux-unconfigured-client");
  const tokens = await (await exchangeCode(worker, env, ctx, issued)).json();
  const response = await rpc(worker, {
    jsonrpc: "2.0", id: 38, method: "tools/call",
    params: { name: "server_status", arguments: {} }
  }, env, ctx, tokens.access_token);
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent.code, "TERMUX_BACKEND_NOT_CONFIGURED");
});

test("MCP tool calls remain OAuth-protected", async () => {
  const { worker } = loadWorker();
  const response = await rpc(worker, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ping", arguments: {} } });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, -32001);
});

test("cron inspection tools use only fixed-host GET requests and redact the API key", async () => {
  const requests = [];
  const mockFetch = async (url, options) => {
    requests.push({ url: String(url), method: options.method, authorization: options.headers.Authorization });
    const payload = String(url) === "https://api.cron-job.org/jobs" ? { jobs: [], someFailed: false }
      : String(url) === "https://api.cron-job.org/jobs/42" ? { jobDetails: { jobId: 42, title: "test" } }
      : String(url) === "https://api.cron-job.org/jobs/42/history" ? { history: [], predictions: [] }
      : (() => { throw new Error("Unexpected upstream URL"); })();
    return new Response(JSON.stringify(payload), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  const { worker, OAuthState } = loadWorker({ fetchImpl: mockFetch });
  const env = oauthEnv();
  const { ctx } = makeContext(OAuthState);
  const issued = await issueAuthorizationCode(worker, env, ctx);
  const tokenResponse = await exchangeCode(worker, env, ctx, issued);
  assert.equal(tokenResponse.status, 200);
  const accessToken = (await tokenResponse.json()).access_token;
  const outputBodies = [];
  for (const [i, [name, args]] of [["cron_list_jobs", {}], ["cron_get_job", { job_id: 42 }], ["cron_get_history", { job_id: 42 }]].entries()) {
    const response = await rpc(worker, { jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name, arguments: args } }, env, ctx, accessToken);
    assert.equal(response.status, 200);
    const body = await response.json();
    outputBodies.push(body);
    assert.equal(body.result.isError, false);
  }
  assert.deepEqual(requests.map(r => r.url), [
    "https://api.cron-job.org/jobs",
    "https://api.cron-job.org/jobs/42",
    "https://api.cron-job.org/jobs/42/history"
  ]);
  assert.equal(requests.every(r => r.method === "GET"), true);
  assert.equal(requests.every(r => r.authorization === "Bearer TEST_ONLY_CRON_API_KEY"), true);
  assert.equal(JSON.stringify(outputBodies).includes("TEST_ONLY_CRON_API_KEY"), false);
});

test("invalid cron job IDs fail before any upstream request", async () => {
  let outboundCalls = 0;
  const { worker, OAuthState } = loadWorker({ fetchImpl: async () => { outboundCalls++; throw new Error("Unexpected upstream call"); } });
  const { ctx } = makeContext(OAuthState);
  const env = oauthEnv();
  const issued = await issueAuthorizationCode(worker, env, ctx);
  const tokenResponse = await exchangeCode(worker, env, ctx, issued);
  const accessToken = (await tokenResponse.json()).access_token;
  const response = await rpc(worker, {
    jsonrpc: "2.0", id: 20, method: "tools/call",
    params: { name: "cron_get_job", arguments: { job_id: 0 } }
  }, env, ctx, accessToken);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent.code, "INVALID_JOB_ID");
  assert.equal(outboundCalls, 0);
});

test("malformed JSON is rejected", async () => {
  const { worker } = loadWorker();
  const response = await request(worker, "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
  assert.equal(response.status, 400);
});

test("MCP endpoint rejects unsupported HTTP methods", async () => {
  const { worker } = loadWorker();
  const response = await request(worker, "/mcp");
  assert.equal(response.status, 405);
  assert.match(response.headers.get("Allow") || "", /POST/);
});

test("unknown paths return 404", async () => {
  const { worker } = loadWorker();
  const response = await request(worker, "/not-a-route");
  assert.equal(response.status, 404);
});

test("OAuth discovery metadata points to the protected resource and authorization server", async () => {
  const { worker } = loadWorker();
  const resourceResponse = await request(worker, "/.well-known/oauth-protected-resource");
  assert.equal(resourceResponse.status, 200);
  const resource = await resourceResponse.json();
  assert.equal(resource.resource, origin);
  assert.deepEqual(resource.authorization_servers, [origin]);
  const serverResponse = await request(worker, "/.well-known/oauth-authorization-server");
  assert.equal(serverResponse.status, 200);
  const server = await serverResponse.json();
  assert.equal(server.issuer, origin);
  assert.equal(server.authorization_endpoint, origin + "/oauth/authorize");
  assert.equal(server.token_endpoint, origin + "/oauth/token");
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
});

test("OAuth dynamic registration accepts only official ChatGPT callback URLs", async () => {
  const { worker } = loadWorker();
  const rejected = await request(worker, "/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["https://attacker.example/callback"] })
  });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, "invalid_redirect_uri");
  const accepted = await request(worker, "/oauth/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT smoke test", redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] })
  });
  assert.equal(accepted.status, 201);
  const body = await accepted.json();
  assert.match(body.client_id, /^wake-/);
});

test("OAuth authorization page describes Cloudflare MCP and not the retired Render wake flow", async () => {
  const { worker } = loadWorker();
  const params = new URLSearchParams({
    response_type: "code", client_id: "smoke-client",
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    code_challenge: "A".repeat(43), code_challenge_method: "S256",
    scope: "wake", state: "smoke-state", resource: origin
  });
  const response = await request(worker, "/oauth/authorize?" + params.toString());
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.match(page, /Authorize Cloudflare MCP/);
  assert.match(page, /read-only tools enabled on this Worker/);
  assert.doesNotMatch(page, /Render|wake your Render service/i);
});

test("CORS allows only the exact ChatGPT origins and same-origin requests", async () => {
  const { worker } = loadWorker();
  const allowed = await request(worker, "/mcp", {
    method: "OPTIONS",
    headers: { Origin: "https://chatgpt.com", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" }
  });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), "https://chatgpt.com");
  const sameOrigin = await request(worker, "/health", { headers: { Origin: origin } });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get("Access-Control-Allow-Origin"), null);
});

test("CORS rejects unknown origins instead of reflecting them", async () => {
  const { worker } = loadWorker();
  const response = await request(worker, "/health", { headers: { Origin: "https://attacker.example" } });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
});

test("OAuth rejects missing CSRF state and unsupported scopes", async () => {
  const { worker } = loadWorker();
  const base = {
    response_type: "code",
    client_id: "smoke-client",
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    code_challenge: "A".repeat(43),
    code_challenge_method: "S256",
    resource: origin
  };
  const noState = await request(worker, "/oauth/authorize?" + new URLSearchParams({ ...base, scope: "wake" }).toString());
  assert.equal(noState.status, 400);
  const extraScope = await request(worker, "/oauth/authorize?" + new URLSearchParams({ ...base, state: "smoke-state", scope: "wake admin" }).toString());
  assert.equal(extraScope.status, 400);
});

test("OAuth refuses identical password and JWT signing secrets", async () => {
  const { worker } = loadWorker();
  const params = new URLSearchParams({
    response_type: "code", client_id: "smoke-client",
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    code_challenge: "A".repeat(43), code_challenge_method: "S256",
    scope: "wake", state: "smoke-state", resource: origin
  });
  const shared = "TEST_ONLY_SHARED_SECRET_VALUE_0123456789";
  const form = new URLSearchParams({ ...Object.fromEntries(params.entries()), password: shared });
  const response = await request(worker, "/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    env: { OAUTH_PASSWORD: shared, JWT_SIGNING_KEY: shared }
  });
  assert.equal(response.status, 503);
});

test("OAuth form endpoints reject oversized bodies", async () => {
  const { worker } = loadWorker();
  const oversized = "x".repeat(17_000);
  const authorize = await request(worker, "/oauth/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: oversized,
    env: oauthEnv()
  });
  assert.equal(authorize.status, 413);
  const token = await request(worker, "/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: oversized,
    env: oauthEnv()
  });
  assert.equal(token.status, 413);
});

test("OAuth authorization fails closed when the legacy shared secret is the only configured value", async () => {
  const { worker } = loadWorker();
  const params = new URLSearchParams({
    response_type: "code", client_id: "smoke-client",
    redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
    code_challenge: "A".repeat(43), code_challenge_method: "S256",
    scope: "wake", state: "smoke-state", resource: origin
  });
  const form = new URLSearchParams({ ...Object.fromEntries(params.entries()), password: "TEST_ONLY_RELAY_ACCESS_TOKEN_0123456789" });
  const response = await request(worker, "/oauth/authorize", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(), env: { RELAY_ACCESS_TOKEN: "TEST_ONLY_RELAY_ACCESS_TOKEN_0123456789" }
  });
  assert.equal(response.status, 503);
});

test("OAuth code is single-use, refresh rotates, and family revocation invalidates access", async () => {
  const { worker, OAuthState } = loadWorker();
  const { ctx, state } = makeContext(OAuthState);
  const env = oauthEnv();
  const issued = await issueAuthorizationCode(worker, env, ctx);
  const tokenResponse = await exchangeCode(worker, env, ctx, issued);
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json();
  assert.ok(tokens.access_token && tokens.refresh_token);

  const replay = await exchangeCode(worker, env, ctx, issued);
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, "invalid_grant");

  const rotatedResponse = await refreshToken(worker, env, ctx, issued.clientId, tokens.refresh_token);
  assert.equal(rotatedResponse.status, 200);
  const rotated = await rotatedResponse.json();
  assert.ok(rotated.access_token && rotated.refresh_token);

  const ping = await rpc(worker, { jsonrpc: "2.0", id: 99, method: "tools/call", params: { name: "ping", arguments: {} } },
    env, ctx);
  assert.equal(ping.status, 401);
  const authorizedPing = await worker.fetch(new Request(origin + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + rotated.access_token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "ping", arguments: {} } })
  }), env, ctx);
  assert.equal(authorizedPing.status, 200);

  const reuse = await refreshToken(worker, env, ctx, issued.clientId, tokens.refresh_token);
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, "invalid_grant");

  const revokedPing = await worker.fetch(new Request(origin + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + rotated.access_token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/call", params: { name: "ping", arguments: {} } })
  }), env, ctx);
  assert.equal(revokedPing.status, 401);
});

test("concurrent authorization-code redemption has exactly one winner", async () => {
  const { worker, OAuthState } = loadWorker();
  const { ctx, state } = makeContext(OAuthState);
  const env = oauthEnv();
  const issued = await issueAuthorizationCode(worker, env, ctx, "concurrent-client");
  const results = await Promise.all([
    exchangeCode(worker, env, ctx, issued),
    exchangeCode(worker, env, ctx, issued)
  ]);
  const statuses = results.map(r => r.status).sort();
  assert.deepEqual(statuses, [200, 400]);
});

test("concurrent refresh-token reuse revokes the family and invalidates the winning access token", async () => {
  const { worker, OAuthState } = loadWorker();
  const { ctx } = makeContext(OAuthState);
  const env = oauthEnv();
  const issued = await issueAuthorizationCode(worker, env, ctx, "refresh-race-client");
  const first = await exchangeCode(worker, env, ctx, issued);
  assert.equal(first.status, 200);
  const tokens = await first.json();
  const results = await Promise.all([
    refreshToken(worker, env, ctx, issued.clientId, tokens.refresh_token),
    refreshToken(worker, env, ctx, issued.clientId, tokens.refresh_token)
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 400]);
  const winner = await Promise.all(results.map(async r => r.status === 200 ? r.json() : null));
  const rotated = winner.find(Boolean);
  assert.ok(rotated?.access_token);
  const revoked = await worker.fetch(new Request(origin + "/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + rotated.access_token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 111, method: "tools/call", params: { name: "ping", arguments: {} } })
  }), env, ctx);
  assert.equal(revoked.status, 401);
});

test("OAuth fails closed if Durable Object state is unavailable", async () => {
  const { worker, OAuthState } = loadWorker();
  const env = oauthEnv();
  const issued = await issueAuthorizationCode(worker, env, undefined);
  const response = await exchangeCode(worker, env, undefined, issued);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "temporarily_unavailable");
});
