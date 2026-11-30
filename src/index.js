import { DurableObject } from "cloudflare:workers";

const PROTOCOL_VERSION = "2025-06-18";
const MCP_PATH = "/mcp";
const SCOPE = "wake";
const ACCESS_TTL = 15 * 60;
const REFRESH_TTL = 30 * 24 * 60 * 60;

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
}
function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function fromB64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
}
function encodeJson(value) {
  return b64url(new TextEncoder().encode(JSON.stringify(value)));
}
function oauthSecretsReady(env) {
  const password = (env.OAUTH_PASSWORD || "").trim();
  const signingKey = (env.JWT_SIGNING_KEY || "").trim();
  return password.length >= 32 && signingKey.length >= 32 && password !== signingKey;
}
async function hmacKey(env) {
  const secret = (env.JWT_SIGNING_KEY || "").trim();
  if (secret.length < 32) throw new Error("OAuth signing secret is not configured.");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signToken(payload, env) {
  const head = encodeJson({ alg: "HS256", typ: "JWT" });
  const body = encodeJson(payload);
  const input = head + "." + body;
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(input));
  return input + "." + b64url(new Uint8Array(signature));
}
async function verifyToken(token, env) {
  if (typeof token !== "string" || token.length > 8192) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const input = parts[0] + "." + parts[1];
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), fromB64url(parts[2]), new TextEncoder().encode(input));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
    if (!payload || !Number.isFinite(payload.exp) || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}
function randomId(bytes = 24) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return b64url(value);
}
const CORS_ALLOWED_ORIGINS = new Set([
  "https://chatgpt.com",
  "https://chat.openai.com"
]);
function isAllowedOrigin(request, workerOrigin) {
  const origin = request.headers.get("Origin");
  return !origin || origin === workerOrigin || CORS_ALLOWED_ORIGINS.has(origin);
}
function corsHeaders(request, workerOrigin) {
  const origin = request.headers.get("Origin");
  if (!origin || origin === workerOrigin || !CORS_ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id",
    "Access-Control-Expose-Headers": "MCP-Protocol-Version, MCP-Session-Id, WWW-Authenticate",
    "Vary": "Origin"
  };
}

export class OAuthState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS consumed_codes (
        jti_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS token_families (
        family_id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        jti_hash TEXT PRIMARY KEY,
        family_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx
        ON refresh_tokens(family_id);
    `);
  }

  consumeCode(jtiHash, expiresAt, now) {
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM consumed_codes WHERE expires_at <= ?", now);
      const inserted = this.sql.exec(
        "INSERT OR IGNORE INTO consumed_codes (jti_hash, expires_at) VALUES (?, ?) RETURNING jti_hash",
        jtiHash,
        expiresAt
      ).toArray();
      return inserted.length === 1;
    });
  }

  createFamily(familyId, clientId, scope, refreshJtiHash, refreshExpiresAt, now) {
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM refresh_tokens WHERE expires_at <= ?", now);
      this.sql.exec(
        "DELETE FROM token_families WHERE family_id NOT IN (SELECT DISTINCT family_id FROM refresh_tokens)"
      );
      this.sql.exec(
        "INSERT INTO token_families (family_id, client_id, scope, created_at, revoked_at) VALUES (?, ?, ?, ?, NULL)",
        familyId,
        clientId,
        scope,
        now
      );
      this.sql.exec(
        "INSERT INTO refresh_tokens (jti_hash, family_id, expires_at, consumed_at) VALUES (?, ?, ?, NULL)",
        refreshJtiHash,
        familyId,
        refreshExpiresAt
      );
      return true;
    });
  }

  rotateRefresh(oldJtiHash, newJtiHash, newExpiresAt, now) {
    return this.ctx.storage.transactionSync(() => {
      const rows = this.sql.exec(
        `SELECT r.expires_at AS token_expires_at, r.consumed_at,
                f.family_id, f.client_id, f.scope, f.revoked_at
           FROM refresh_tokens r
           JOIN token_families f ON f.family_id = r.family_id
          WHERE r.jti_hash = ?`,
        oldJtiHash
      ).toArray();
      if (rows.length !== 1) return { status: "invalid" };
      const row = rows[0];
      if (row.token_expires_at <= now) return { status: "expired" };
      if (row.revoked_at !== null) return { status: "revoked" };
      if (row.consumed_at !== null) {
        this.sql.exec(
          "UPDATE token_families SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
          now,
          row.family_id
        );
        return { status: "reuse" };
      }
      const consumed = this.sql.exec(
        "UPDATE refresh_tokens SET consumed_at = ? WHERE jti_hash = ? AND consumed_at IS NULL RETURNING jti_hash",
        now,
        oldJtiHash
      ).toArray();
      if (consumed.length !== 1) {
        this.sql.exec(
          "UPDATE token_families SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL",
          now,
          row.family_id
        );
        return { status: "reuse" };
      }
      const inserted = this.sql.exec(
        `INSERT INTO refresh_tokens (jti_hash, family_id, expires_at, consumed_at)
         SELECT ?, family_id, ?, NULL FROM token_families
          WHERE family_id = ? AND revoked_at IS NULL
         RETURNING jti_hash`,
        newJtiHash,
        newExpiresAt,
        row.family_id
      ).toArray();
      if (inserted.length !== 1) throw new Error("REFRESH_FAMILY_REVOKED");
      return {
        status: "rotated",
        familyId: row.family_id,
        clientId: row.client_id,
        scope: row.scope
      };
    });
  }

  isFamilyActive(familyId) {
    if (typeof familyId !== "string" || !familyId) return false;
    const rows = this.sql.exec(
      "SELECT family_id FROM token_families WHERE family_id = ? AND revoked_at IS NULL",
      familyId
    ).toArray();
    return rows.length === 1;
  }
}

function htmlEscape(value) {
  return String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}
function validRedirect(uri) {
  try {
    const u = new URL(uri);
    if (u.protocol !== "https:" || u.username || u.password || u.hash) return false;
    return u.hostname === "chatgpt.com" &&
      (u.pathname === "/connector_platform_oauth_redirect" || u.pathname.startsWith("/connector/oauth/"));
  } catch {
    return false;
  }
}
function validResource(value, origin) {
  return value === origin || value === origin + "/";
}
function oauthMetadata(origin) {
  return {
    issuer: origin,
    authorization_endpoint: origin + "/oauth/authorize",
    token_endpoint: origin + "/oauth/token",
    registration_endpoint: origin + "/oauth/register",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true
  };
}
function resourceMetadata(origin) {
  return {
    resource: origin,
    authorization_servers: [origin],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"]
  };
}
function oauthError(error, description, status = 400) {
  return json({ error, error_description: description }, status, { "Cache-Control": "no-store" });
}
async function handleRegister(request) {
  let body;
  try { body = await request.json(); } catch { return oauthError("invalid_client_metadata", "Expected a JSON registration request."); }
  const redirects = Array.isArray(body?.redirect_uris) ? body.redirect_uris : [];
  if (!redirects.length || redirects.length > 5 || redirects.some(uri => !validRedirect(uri))) {
    return oauthError("invalid_redirect_uri", "Only the official ChatGPT HTTPS OAuth callback URLs are accepted.");
  }
  if (body.response_types && !body.response_types.includes("code")) return oauthError("invalid_client_metadata", "Only authorization code flow is supported.");
  if (body.grant_types && body.grant_types.some(x => !["authorization_code", "refresh_token"].includes(x))) {
    return oauthError("invalid_client_metadata", "Unsupported grant type.");
  }
  return json({
    client_id: "wake-" + randomId(18),
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "ChatGPT",
    redirect_uris: redirects,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  }, 201);
}
function authorizeParams(params, origin) {
  const redirectUri = params.get("redirect_uri") || "";
  const challenge = params.get("code_challenge") || "";
  return {
    response_type: params.get("response_type") || "",
    client_id: params.get("client_id") || "",
    redirect_uri: redirectUri,
    state: params.get("state") || "",
    scope: params.get("scope") || SCOPE,
    resource: params.get("resource") || "",
    code_challenge: challenge,
    code_challenge_method: params.get("code_challenge_method") || ""
  };
}
function validAuthorize(p, origin) {
  return p.response_type === "code" &&
    p.client_id.length > 0 && p.client_id.length <= 512 &&
    validRedirect(p.redirect_uri) &&
    p.code_challenge_method === "S256" &&
    /^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge) &&
    p.scope === SCOPE &&
    p.state.length > 0 && p.state.length <= 512 &&
    validResource(p.resource, origin);
}
function loginPage(p, errorText = "") {
  const hidden = Object.entries(p).map(([key, value]) =>
    '<input type="hidden" name="' + key + '" value="' + htmlEscape(value) + '">').join("");
  const error = errorText ? '<p role="alert" style="color:#b42318">' + htmlEscape(errorText) + "</p>" : "";
  const page = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Authorize Cloudflare MCP</title><body style="font:16px system-ui;max-width:440px;margin:8vh auto;padding:24px;color:#222">' +
    '<h2>Connect Cloudflare MCP</h2><p>Enter the private Cloudflare access password to authorize ChatGPT to use the read-only tools enabled on this Worker.</p>' +
    error + '<form method="post" action="/oauth/authorize">' + hidden +
    '<label for="password">Cloudflare access password</label><br><input id="password" name="password" type="password" autocomplete="current-password" required style="box-sizing:border-box;width:100%;padding:12px;margin:10px 0 18px">' +
    '<button type="submit" style="padding:12px 18px">Authorize</button></form>' +
    '<p style="font-size:12px;color:#666">The password is checked by this Worker and is never returned to ChatGPT.</p></body></html>';
  return new Response(page, { status: errorText ? 400 : 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } });
}
async function handleAuthorize(request, env, url) {
  if (request.method === "GET") {
    const p = authorizeParams(url.searchParams, url.origin);
    if (!validAuthorize(p, url.origin)) return oauthError("invalid_request", "The authorization request is missing required OAuth or PKCE parameters.");
    return loginPage(p);
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/x-www-form-urlencoded")) return oauthError("invalid_request", "Expected form-encoded authorization request.");
  const rawForm = await request.text();
  if (rawForm.length > 16_384) return oauthError("invalid_request", "Authorization request is too large.", 413);
  const form = new URLSearchParams(rawForm);
  const p = authorizeParams(new URLSearchParams([...form.entries()].filter(([k]) => k !== "password")), url.origin);
  if (!validAuthorize(p, url.origin)) return oauthError("invalid_request", "The authorization request is invalid.");
  const supplied = String(form.get("password") || "");
  const expected = (env.OAUTH_PASSWORD || "").trim();
  if (!oauthSecretsReady(env)) return oauthError("server_error", "Two distinct OAuth Preview secrets are required.", 503);
  if (supplied.length !== expected.length || !constantTimeEqual(supplied, expected)) {
    return loginPage(p, "Incorrect Cloudflare MCP access password.");
  }
  const now = Math.floor(Date.now() / 1000);
  let code;
  try {
    code = await signToken({
      typ: "code", iss: url.origin, aud: url.origin, sub: p.client_id,
      redirect_uri: p.redirect_uri, challenge: p.code_challenge,
      scope: p.scope, resource: p.resource, state: p.state,
      iat: now, exp: now + 300, jti: randomId(12)
    }, env);
  } catch {
    return oauthError("server_error", "OAuth signing key is not configured.", 503);
  }
  const redirect = new URL(p.redirect_uri);
  redirect.searchParams.set("code", code);
  if (p.state) redirect.searchParams.set("state", p.state);
  redirect.searchParams.set("iss", url.origin);
  // Some in-app browsers do not follow a POST 302 reliably. Show an explicit,
  // one-tap continuation link to the validated ChatGPT callback as a fallback.
  const callback = htmlEscape(redirect.toString());
  const successPage = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Authorization successful</title><body style="font:16px system-ui;max-width:440px;margin:8vh auto;padding:24px;color:#222">' +
    '<h2>Authorization successful</h2><p>Your Cloudflare MCP access has been approved. Continue back to ChatGPT to finish connecting.</p>' +
    '<p><a href="' + callback + '" style="display:inline-block;padding:12px 18px;background:#2563eb;color:white;border-radius:8px;text-decoration:none">Continue to ChatGPT</a></p>' +
    '<p style="font-size:12px;color:#666">This link contains a short-lived, single-use authorization code.</p></body></html>';
  return new Response(successPage, { status: 200, headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  } });
}
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function sha256Id(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return b64url(new Uint8Array(digest));
}
function oauthStateStub(ctx) {
  const exported = ctx?.exports?.OAuthState;
  if (!exported || typeof exported.getByName !== "function") throw new Error("OAUTH_STATE_UNAVAILABLE");
  return exported.getByName("oauth-state");
}
async function handleToken(request, env, url, ctx) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/x-www-form-urlencoded")) return oauthError("invalid_request", "Expected form-encoded token request.");
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > 16_384) return oauthError("invalid_request", "Token request is too large.", 413);
  const rawBody = await request.text();
  if (rawBody.length > 16_384) return oauthError("invalid_request", "Token request is too large.", 413);
  const form = new URLSearchParams(rawBody);
  const grant = form.get("grant_type");
  const resource = form.get("resource") || "";
  if (!validResource(resource, url.origin)) return oauthError("invalid_target", "The resource parameter does not match this MCP server.");
  const clientId = form.get("client_id") || "";
  const now = Math.floor(Date.now() / 1000);
  if (!oauthSecretsReady(env)) return oauthError("server_error", "Two distinct OAuth Preview secrets are required.", 503);
  try {
    await hmacKey(env);
  } catch {
    return oauthError("server_error", "OAuth signing key is not configured.", 503);
  }
  let state;
  try {
    state = oauthStateStub(ctx);
  } catch {
    return oauthError("temporarily_unavailable", "OAuth state storage is not available.", 503);
  }
  if (grant === "authorization_code") {
    const code = await verifyToken(form.get("code") || "", env);
    const verifier = form.get("code_verifier") || "";
    if (!code || code.typ !== "code" || code.iss !== url.origin || code.aud !== url.origin ||
        code.sub !== clientId || code.redirect_uri !== form.get("redirect_uri") ||
        code.resource !== resource || typeof code.jti !== "string" ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
      return oauthError("invalid_grant", "The authorization code or PKCE verifier is invalid.");
    }
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    if (b64url(new Uint8Array(digest)) !== code.challenge) return oauthError("invalid_grant", "PKCE verification failed.");
    const familyId = randomId(18);
    const refreshJti = randomId(16);
    const refreshJtiHash = await sha256Id(refreshJti);
    let accessToken;
    let refreshToken;
    try {
      accessToken = await signToken({
        typ: "access", iss: url.origin, aud: url.origin, sub: clientId,
        scope: code.scope, family_id: familyId, iat: now,
        exp: now + ACCESS_TTL, jti: randomId(12)
      }, env);
      refreshToken = await signToken({
        typ: "refresh", iss: url.origin, aud: url.origin, sub: clientId,
        scope: code.scope, family_id: familyId, iat: now,
        exp: now + REFRESH_TTL, jti: refreshJti
      }, env);
      const consumed = await state.consumeCode(await sha256Id(code.jti), code.exp, now);
      if (!consumed) return oauthError("invalid_grant", "The authorization code has already been redeemed.");
      await state.createFamily(familyId, clientId, code.scope, refreshJtiHash, now + REFRESH_TTL, now);
    } catch {
      return oauthError("temporarily_unavailable", "OAuth state could not be committed. Reauthorize and try again.", 503);
    }
    return json({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refreshToken, scope: code.scope });
  }
  if (grant === "refresh_token") {
    const old = await verifyToken(form.get("refresh_token") || "", env);
    if (!old || old.typ !== "refresh" || old.iss !== url.origin || old.aud !== url.origin ||
        old.sub !== clientId || typeof old.jti !== "string" || typeof old.family_id !== "string") {
      return oauthError("invalid_grant", "The refresh token is invalid or expired.");
    }
    const refreshJti = randomId(16);
    const refreshJtiHash = await sha256Id(refreshJti);
    let accessToken;
    let refreshToken;
    try {
      accessToken = await signToken({
        typ: "access", iss: url.origin, aud: url.origin, sub: clientId,
        scope: old.scope, family_id: old.family_id, iat: now,
        exp: now + ACCESS_TTL, jti: randomId(12)
      }, env);
      refreshToken = await signToken({
        typ: "refresh", iss: url.origin, aud: url.origin, sub: clientId,
        scope: old.scope, family_id: old.family_id, iat: now,
        exp: now + REFRESH_TTL, jti: refreshJti
      }, env);
      const result = await state.rotateRefresh(
        await sha256Id(old.jti),
        refreshJtiHash,
        now + REFRESH_TTL,
        now
      );
      if (result.status !== "rotated" || result.clientId !== clientId || result.familyId !== old.family_id) {
        return oauthError("invalid_grant", "The refresh token is invalid, expired, or has already been used.");
      }
    } catch {
      return oauthError("temporarily_unavailable", "Refresh rotation could not be committed. Reauthorize and try again.", 503);
    }
    return json({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refreshToken, scope: old.scope });
  }
  return oauthError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
}
async function validAccess(request, env, origin, ctx) {
  const header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = await verifyToken(header.slice(7), env);
  if (!token || token.typ !== "access" || token.iss !== origin || token.aud !== origin ||
      !token.scope?.split(/\s+/).includes(SCOPE) || typeof token.family_id !== "string") return null;
  try {
    const state = oauthStateStub(ctx);
    return await state.isFamilyActive(token.family_id) ? token : null;
  } catch {
    return null;
  }
}

async function cronApiRequest(env, path) {
  const apiKey = (env.CRON_JOB_ORG_API_KEY || "").trim();
  if (!apiKey) throw new Error("CRON_API_KEY_NOT_CONFIGURED");
  if (!/^\/(jobs(?:\/\d+(?:\/history)?)?)$/.test(path)) throw new Error("INVALID_API_PATH");
  const response = await fetch("https://api.cron-job.org" + path, {
    method: "GET",
    headers: { "Authorization": "Bearer " + apiKey, "Accept": "application/json" },
    signal: AbortSignal.timeout(15000)
  });
  if (response.status === 401 || response.status === 403) {
    try { await response.body?.cancel(); } catch {}
    throw new Error("CRON_API_AUTH_FAILED");
  }
  if (response.status === 429) {
    try { await response.body?.cancel(); } catch {}
    throw new Error("CRON_API_RATE_LIMITED");
  }
  if (!response.ok) {
    const status = response.status;
    try { await response.body?.cancel(); } catch {}
    throw new Error("CRON_API_HTTP_" + status);
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    try { await response.body?.cancel(); } catch {}
    throw new Error("CRON_API_INVALID_CONTENT_TYPE");
  }
  return await response.json();
}
function validJobId(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
}
function cronTools() {
  return [
    {
      name: "ping",
      description: "Check whether this Cloudflare-hosted cron-job.org MCP server is online and whether its API secret is configured. Does not consume cron-job.org API quota.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      securitySchemes: [{ type: "oauth2", scopes: [SCOPE] }]
    },
    {
      name: "cron_list_jobs",
      description: "List cron jobs in the connected cron-job.org account. Read-only; does not create, update, enable, disable, or delete jobs.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      securitySchemes: [{ type: "oauth2", scopes: [SCOPE] }]
    },
    {
      name: "cron_get_job",
      description: "Get details for one cron-job.org job by numeric job_id. Read-only.",
      inputSchema: { type: "object", properties: { job_id: { type: "integer", minimum: 1 } }, required: ["job_id"], additionalProperties: false },
      securitySchemes: [{ type: "oauth2", scopes: [SCOPE] }]
    },
    {
      name: "cron_get_history",
      description: "Get execution history and upcoming predictions for one cron-job.org job by numeric job_id. Read-only.",
      inputSchema: { type: "object", properties: { job_id: { type: "integer", minimum: 1 } }, required: ["job_id"], additionalProperties: false },
      securitySchemes: [{ type: "oauth2", scopes: [SCOPE] }]
    }
  ];
}

function termuxBackendReady(env) {
  const binding = env?.TERMUX_STATUS;
  const token = String(env?.TERMUX_ADAPTER_TOKEN || "").trim();
  const password = String(env?.OAUTH_PASSWORD || "").trim();
  const signingKey = String(env?.JWT_SIGNING_KEY || "").trim();
  return typeof binding?.fetch === "function" &&
    token.length >= 32 &&
    token !== password &&
    token !== signingKey;
}
function termuxTools() {
  return [{
    name: "server_status",
    description: "Read the current Termux MCP server status timestamp. Read-only; does not expose process, environment, filesystem, or tool inventory.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    securitySchemes: [{ type: "oauth2", scopes: [SCOPE] }]
  }];
}
async function callTermuxTool(name, args, env) {
  if (name !== "server_status") throw new Error("UNKNOWN_TOOL");
  if (!termuxBackendReady(env)) throw new Error("TERMUX_BACKEND_NOT_CONFIGURED");
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) {
    throw new Error("INVALID_TERMUX_ARGUMENTS");
  }
  const id = "termux-" + randomId(12);
  const payload = {
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "server_status", arguments: {} }
  };
  let response;
  try {
    response = await env.TERMUX_STATUS.fetch(new Request("http://termux-status.internal/mcp", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + String(env.TERMUX_ADAPTER_TOKEN).trim(),
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000)
    }));
  } catch {
    throw new Error("TERMUX_BACKEND_UNAVAILABLE");
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch {}
    throw new Error("TERMUX_BACKEND_UNAVAILABLE");
  }
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    try { await response.body?.cancel(); } catch {}
    throw new Error("TERMUX_BACKEND_INVALID_RESPONSE");
  }
  let raw;
  try { raw = await response.text(); } catch { throw new Error("TERMUX_BACKEND_INVALID_RESPONSE"); }
  if (raw.length > 8192) throw new Error("TERMUX_BACKEND_INVALID_RESPONSE");
  let body;
  try { body = JSON.parse(raw); } catch { throw new Error("TERMUX_BACKEND_INVALID_RESPONSE"); }
  const result = body?.result;
  if (!body || body.jsonrpc !== "2.0" || body.id !== id || body.error ||
      !result || result.isError !== false ||
      Object.keys(result).sort().join(",") !== "content,isError" ||
      !Array.isArray(result.content) || result.content.length !== 1 ||
      result.content[0]?.type !== "text" || typeof result.content[0].text !== "string") {
    throw new Error("TERMUX_BACKEND_INVALID_RESPONSE");
  }
  const match = /^Workspace online: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?)$/.exec(result.content[0].text);
  if (!match) throw new Error("TERMUX_BACKEND_INVALID_RESPONSE");
  return { status: "ok", service: "termux-mcp", timestamp: match[1] };
}

async function callCronTool(name, args, env) {
  if (name === "ping") {
    return {
      status: "ok",
      service: "cloudflare-cron-job-org-mcp",
      cronApiConfigured: Boolean((env.CRON_JOB_ORG_API_KEY || "").trim()),
      mode: "read-only"
    };
  }
  if (name === "cron_list_jobs") return await cronApiRequest(env, "/jobs");
  if (name === "cron_get_job") {
    if (!validJobId(args?.job_id)) throw new Error("INVALID_JOB_ID");
    return await cronApiRequest(env, "/jobs/" + args.job_id);
  }
  if (name === "cron_get_history") {
    if (!validJobId(args?.job_id)) throw new Error("INVALID_JOB_ID");
    return await cronApiRequest(env, "/jobs/" + args.job_id + "/history");
  }
  throw new Error("UNKNOWN_TOOL");
}

async function handleRpc(request, env, url, ctx) {
  let body;
  try { body = await request.json(); } catch { return new Response("Invalid JSON", { status: 400 }); }
  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") return json({ jsonrpc: "2.0", id: body?.id ?? null, error: { code: -32600, message: "Invalid JSON-RPC request" } });
  const id = body.id;
  if (body.method === "notifications/initialized" || body.method === "notifications/cancelled") return new Response(null, { status: 202 });
  if (body.method === "initialize") {
    return json({ jsonrpc: "2.0", id, result: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "cloudflare-mcp-gateway", version: "1.5.0" },
      instructions: "This Cloudflare-hosted MCP gateway provides read-only access to cron-job.org jobs and execution history. If a Preview VPC service binding and a separate internal credential are configured, it also exposes the read-only Termux server_status tool. It does not create, update, enable, disable, delete, or manually trigger cron jobs."
    }});
  }
  if (body.method === "ping") return json({ jsonrpc: "2.0", id, result: {} });
  if (body.method === "tools/list") {
    const tools = cronTools();
    if (termuxBackendReady(env)) tools.push(...termuxTools());
    return json({ jsonrpc: "2.0", id, result: { tools }});
  }
  if (body.method === "tools/call") {
    const auth = await validAccess(request, env, url.origin, ctx);
    if (!auth) {
      const metadata = url.origin + "/.well-known/oauth-protected-resource";
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32001, message: "OAuth authorization is required." } }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "WWW-Authenticate": 'Bearer resource_metadata="' + metadata + '", scope="' + SCOPE + '"' }
      });
    }
    const params = body.params || {};
    const name = params.name;
    try {
      const result = name === "server_status"
        ? await callTermuxTool(name, params.arguments || {}, env)
        : await callCronTool(name, params.arguments || {}, env);
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false }});
    } catch (error) {
      const message = String(error?.message || "TOOL_FAILED");
      const result = { status: "error", code: message, message:
        message === "CRON_API_KEY_NOT_CONFIGURED" ? "Cloudflare secret CRON_JOB_ORG_API_KEY is not configured."
        : message === "CRON_API_AUTH_FAILED" ? "cron-job.org rejected the API key. Verify the secret in Cloudflare."
        : message === "CRON_API_RATE_LIMITED" ? "cron-job.org API quota or rate limit was reached."
        : message === "INVALID_JOB_ID" ? "job_id must be a positive integer."
        : message === "TERMUX_BACKEND_NOT_CONFIGURED" ? "The private Termux status backend is not configured in this Preview."
        : message === "INVALID_TERMUX_ARGUMENTS" ? "server_status does not accept arguments."
        : message === "TERMUX_BACKEND_INVALID_RESPONSE" ? "The private Termux backend returned an invalid response."
        : message === "TERMUX_BACKEND_UNAVAILABLE" ? "The private Termux status backend is temporarily unavailable."
        : message.startsWith("CRON_API_HTTP_") ? "cron-job.org API returned HTTP " + message.slice("CRON_API_HTTP_".length) + "."
        : "The requested MCP tool could not complete." };
      return json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: true }});
    }
  }
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: "Method not found" } });
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!isAllowedOrigin(request, url.origin)) return new Response("Origin not allowed", { status: 403, headers: { "Cache-Control": "no-store", "Vary": "Origin" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, url.origin) });
    if (url.pathname === "/health" && request.method === "GET") {
      let oauthState = "configured";
      if (env.OAUTH_STATE_PROBE === "true") {
        try {
          await oauthStateStub(ctx).isFamilyActive("health-probe");
          oauthState = "ready";
        } catch {
          oauthState = "unavailable";
        }
      }
      const termuxReady = termuxBackendReady(env);
      const features = ["cron_list_jobs", "cron_get_job", "cron_get_history", "ping"];
      if (termuxReady) features.push("server_status");
      return json({
        status: oauthState === "unavailable" ? "degraded" : "ok",
        service: "cloudflare-mcp-gateway",
        version: "1.5.0",
        features,
        termuxBackend: termuxReady ? "ready" : "not_configured",
        oauthState,
        tokenRotation: true
      }, oauthState === "unavailable" ? 503 : 200, corsHeaders(request, url.origin));
    }
    if (url.pathname === "/.well-known/oauth-protected-resource" && request.method === "GET") return json(resourceMetadata(url.origin), 200, corsHeaders(request, url.origin));
    if (url.pathname === "/.well-known/oauth-authorization-server" && request.method === "GET") return json(oauthMetadata(url.origin), 200, corsHeaders(request, url.origin));
    if (url.pathname === "/oauth/register") return request.method === "POST" ? handleRegister(request) : new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    if (url.pathname === "/oauth/authorize") return handleAuthorize(request, env, url);
    if (url.pathname === "/oauth/token") return handleToken(request, env, url, ctx);
    if (url.pathname !== MCP_PATH) return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Streamable HTTP MCP endpoint accepts POST requests.", { status: 405, headers: { Allow: "POST, OPTIONS" } });
    const response = await handleRpc(request, env, url, ctx);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders(request, url.origin))) headers.set(key, value);
    headers.set("MCP-Protocol-Version", PROTOCOL_VERSION);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  }
};