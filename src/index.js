const MAX_BODY_BYTES = 512 * 1024;
const CODE_LENGTH = 4;
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_CAPACITY = CODE_ALPHABET.length ** CODE_LENGTH;
const NEVER_EXPIRES = 253402300799;
const BLOCKED_CODES = ["FUCK", "CUNT", "TWAT", "CRAP", "COCK", "PORN", "ANAL", "RAPE", "FAGS", "FAGG", "NIGG", "NIGS"];
const REQUIRED_GROUP_ID = 10608653;
const MEMBERSHIP_CACHE_SECONDS = 30 * 60;
const TIMESTAMP_TOLERANCE_SECONDS = 120;
const USER_REQUESTS_PER_MINUTE = 12;
const IP_REQUESTS_PER_MINUTE = 30;
const ADMIN_ORIGIN = "https://2036revolution.github.io";
const ADMIN_SESSION_SECONDS = 1800;

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-roblox-userid, x-request-timestamp, x-request-nonce",
    "access-control-max-age": "86400"
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders()
    }
  });
}

function makeCode() {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
  if (BLOCKED_CODES.includes(code)) return null;
  return code;
}

async function readRequestJson(request) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BODY_BYTES) throw new Error("PAYLOAD_TOO_LARGE");
  const body = await request.text();
  if (new TextEncoder().encode(body).byteLength > MAX_BODY_BYTES) throw new Error("PAYLOAD_TOO_LARGE");

  let parsed;
  try { parsed = JSON.parse(body); } catch { throw new Error("INVALID_JSON"); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("INVALID_BUILD");
  return { body, parsed };
}

async function enforceRateLimit(env, key, limit, now) {
  const minute = Math.floor(now / 60);
  const bucket = `${key}:${minute}`;
  const row = await env.DB.prepare(
    "INSERT INTO rate_limits (bucket, request_count) VALUES (?, 1) " +
    "ON CONFLICT(bucket) DO UPDATE SET request_count = request_count + 1 " +
    "RETURNING request_count"
  ).bind(bucket).first();

  // Keep only the current and immediately previous minute of rate-limit buckets.
  await env.DB.prepare("DELETE FROM rate_limits WHERE bucket NOT LIKE ? AND bucket NOT LIKE ?")
    .bind(`%:${minute}`, `%:${minute - 1}`).run();

  return Number(row?.request_count || 0) <= limit;
}

async function authorize(request, env) {
  if (!env.DB) return { response: json({ error: "Database is not configured." }, 500) };

  const userId = request.headers.get("x-roblox-userid") || "";
  const timestampText = request.headers.get("x-request-timestamp") || "";
  const nonce = request.headers.get("x-request-nonce") || "";
  if (!/^\d{1,20}$/.test(userId) || Number(userId) < 1) {
    return { response: json({ error: "A valid Roblox UserId is required." }, 401) };
  }
  if (!/^\d{10}$/.test(timestampText) || !/^[0-9a-fA-F-]{36}$/.test(nonce)) {
    return { response: json({ error: "Request timestamp or nonce is missing." }, 401) };
  }

  const now = Math.floor(Date.now() / 1000);
  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > TIMESTAMP_TOLERANCE_SECONDS) {
    return { response: json({ error: "Request timestamp is expired or invalid." }, 401) };
  }

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHashBytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  const ipHash = [...new Uint8Array(ipHashBytes)].map(x => x.toString(16).padStart(2, "0")).join("");
  try {
    const [userAllowed, ipAllowed] = await Promise.all([
      enforceRateLimit(env, `user:${userId}`, USER_REQUESTS_PER_MINUTE, now),
      enforceRateLimit(env, `ip:${ipHash}`, IP_REQUESTS_PER_MINUTE, now)
    ]);
    if (!userAllowed || !ipAllowed) {
      return { response: json({ error: "Too many requests. Please wait a minute." }, 429) };
    }

    // Remove expired one-time nonces so this table cannot grow indefinitely.
    await env.DB.prepare("DELETE FROM request_nonces WHERE expires_at <= ?").bind(now).run();
    const nonceResult = await env.DB.prepare(
      "INSERT OR IGNORE INTO request_nonces (nonce, expires_at) VALUES (?, ?)"
    ).bind(nonce, now + TIMESTAMP_TOLERANCE_SECONDS * 2).run();
    if (nonceResult.meta?.changes !== 1) {
      return { response: json({ error: "This request has already been used." }, 409) };
    }

    const setting = await env.DB.prepare(
      "SELECT value FROM app_settings WHERE key = 'require_group_membership'"
    ).first();
    const requireMembership = setting ? String(setting.value) !== "0" : true;

    if (requireMembership) {
      const cached = await env.DB.prepare(
        "SELECT is_member, checked_at FROM membership_cache WHERE user_id = ?"
      ).bind(userId).first();

      let isMember;
      if (cached && now - Number(cached.checked_at) < MEMBERSHIP_CACHE_SECONDS) {
        isMember = Number(cached.is_member) === 1;
      } else {
        let groupResponse;
        try {
          groupResponse = await fetch(
            `https://groups.roblox.com/v2/users/${userId}/groups/roles`,
            { headers: { "accept": "application/json" }, signal: AbortSignal.timeout(5000) }
          );
        } catch {
          return { response: json({ error: "Roblox membership verification is temporarily unavailable." }, 503) };
        }
        if (!groupResponse.ok) {
          return { response: json({ error: "Roblox membership verification is temporarily unavailable." }, 503) };
        }
        const groupData = await groupResponse.json();
        isMember = Array.isArray(groupData.data) && groupData.data.some(
          item => Number(item.group?.id) === REQUIRED_GROUP_ID
        );
        await env.DB.prepare(
          "INSERT INTO membership_cache (user_id, is_member, checked_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(user_id) DO UPDATE SET is_member = excluded.is_member, checked_at = excluded.checked_at"
        ).bind(userId, isMember ? 1 : 0, now).run();
      }

      if (!isMember) return { response: json({ error: "You must be a member of the required Roblox group." }, 403) };
    }
    return { userId };
  } catch {
    return { response: json({ error: "Security check temporarily failed. Please try again." }, 503) };
  }
}

async function enforceExportCooldown(env, userId) {
  const now = Date.now();
  const row = await env.DB.prepare(
    "INSERT INTO export_guard (user_id, last_attempt_ms, rapid_count, blocked_until_ms) VALUES (?, ?, 0, 0) " +
    "ON CONFLICT(user_id) DO UPDATE SET " +
    "rapid_count = CASE WHEN excluded.last_attempt_ms - export_guard.last_attempt_ms < 5000 THEN export_guard.rapid_count + 1 ELSE 0 END, " +
    "blocked_until_ms = CASE WHEN export_guard.blocked_until_ms > excluded.last_attempt_ms THEN export_guard.blocked_until_ms " +
    "WHEN excluded.last_attempt_ms - export_guard.last_attempt_ms < 5000 AND export_guard.rapid_count >= 2 THEN excluded.last_attempt_ms + 20000 ELSE 0 END, " +
    "cooldown_until_ms = CASE WHEN excluded.last_attempt_ms - export_guard.last_attempt_ms < 1000 THEN export_guard.last_attempt_ms + 1000 ELSE 0 END, " +
    "last_attempt_ms = excluded.last_attempt_ms " +
    "RETURNING rapid_count, blocked_until_ms, cooldown_until_ms"
  ).bind(userId, now).first();

  if (Number(row?.blocked_until_ms || 0) > now) {
    return { blocked: true, retryAfter: Math.ceil((Number(row.blocked_until_ms) - now) / 1000) };
  }
  if (Number(row?.cooldown_until_ms || 0) > now) {
    return { blocked: false, cooldown: true, retryAfter: Math.ceil((Number(row.cooldown_until_ms) - now) / 1000) };
  }
  return { blocked: false, cooldown: false };
}

function isStorageFullError(error) {
  const message = String(error?.message || error || "").toLowerCase();
  return message.includes("sqlite_full") || message.includes("database or disk is full") || message.includes("database is full") || message.includes("storage quota") || message.includes("storage limit") || message.includes("quota exceeded");
}
async function replaceLeastRecentlyUsedBuild(env, body, now) {
  const oldest = await env.DB.prepare("SELECT code FROM builds ORDER BY last_accessed ASC, created_at ASC LIMIT 1").first();
  if (!oldest?.code) return { ok: false, code: null };
  const result = await env.DB.prepare("UPDATE builds SET payload = ?, created_at = ?, expires_at = ?, last_accessed = ? WHERE code = ?").bind(body, now, NEVER_EXPIRES, now, oldest.code).run();
  return { ok: result.meta?.changes === 1, code: oldest.code };
}
async function saveBuild(request, env) {
  const auth = await authorize(request, env);
  if (auth.response) return auth.response;
  const cooldown = await enforceExportCooldown(env, auth.userId);
  if (cooldown.blocked) return json({ error: "Export paused because of repeated rapid requests. Please wait.", retryAfter: cooldown.retryAfter }, 429);
  if (cooldown.cooldown) return json({ error: "Please wait one second before exporting again.", retryAfter: cooldown.retryAfter }, 429);
  let body;
  try { ({ body } = await readRequestJson(request)); }
  catch (error) {
    if (error.message === "PAYLOAD_TOO_LARGE") return json({ error: "Build is too large. Maximum size is 512 KiB." }, 413);
    if (error.message === "INVALID_JSON") return json({ error: "Request body must be valid JSON." }, 400);
    return json({ error: "Build must be a JSON object." }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  let storageFull = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    const code = makeCode();
    if (!code) continue;
    try {
      const result = await env.DB.prepare("INSERT OR IGNORE INTO builds (code, payload, created_at, expires_at, last_accessed) VALUES (?, ?, ?, ?, ?)").bind(code, body, now, NEVER_EXPIRES, now).run();
      if (result.meta?.changes === 1) return json({ success: true, code, createdAt: now, expiresAt: null }, 201);
    } catch (error) {
      if (isStorageFullError(error)) { storageFull = true; break; }
      console.error("Build insert failed:", error);
      return json({ error: "SAVE_FAILED" }, 503);
    }
  }
  let count;
  try { count = await env.DB.prepare("SELECT COUNT(*) AS total FROM builds").first(); }
  catch (error) {
    console.error("Build count failed:", error);
    return json({ error: storageFull ? "STORAGE_FULL" : "SAVE_FAILED" }, storageFull ? 507 : 503);
  }
  const codePoolFull = Number(count?.total || 0) >= CODE_CAPACITY - BLOCKED_CODES.length;
  if (storageFull || codePoolFull) {
    try {
      const recycled = await replaceLeastRecentlyUsedBuild(env, body, now);
      if (recycled.ok) return json({ success: true, code: recycled.code, createdAt: now, expiresAt: null, recycled: true }, 201);
    } catch (error) {
      console.error("Build recycling failed:", error);
      if (!isStorageFullError(error)) return json({ error: "SAVE_FAILED" }, 503);
    }
    if (storageFull) return json({ error: "STORAGE_FULL", message: "Storage is full and an older build could not be safely replaced." }, 507);
  }
  return json({ error: "Could not allocate a build code. Please try again." }, 503);
}
async function getBuild(code, request, env) {

  const auth = await authorize(request, env);
  if (auth.response) return auth.response;
  if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/.test(code) || BLOCKED_CODES.includes(code.toUpperCase())) {
    return json({ error: "Build code was not found." }, 404);
  }
  const row = await env.DB.prepare(
    "SELECT payload FROM builds WHERE code = ?"
  ).bind(code).first();
  if (!row) return json({ error: "Build code was not found." }, 404);
  await env.DB.prepare("UPDATE builds SET last_accessed = ? WHERE code = ?")
    .bind(Math.floor(Date.now() / 1000), code).run();
  return new Response(row.payload, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders()
    }
  });
}


function adminCorsHeaders(origin) {
  if (origin !== ADMIN_ORIGIN) return null;
  return { "access-control-allow-origin": ADMIN_ORIGIN, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization", "access-control-max-age": "86400", "vary": "Origin" };
}
function adminJson(request, data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...adminCorsHeaders(request.headers.get("Origin")) } });
}
function b64encode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  let value = btoa(binary).split("+").join("-").split("/").join("_");
  while (value.endsWith("=")) value = value.slice(0, -1);
  return value;
}
function b64decode(value) {
  const normalized = value.split("-").join("+").split("_").join("/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
async function adminKey(env) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(env.CODELIST_SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function createAdminToken(env) {
  const payload = b64encode(new TextEncoder().encode(JSON.stringify({ scope: "codelist", exp: Math.floor(Date.now() / 1000) + ADMIN_SESSION_SECONDS })));
  const signature = await crypto.subtle.sign("HMAC", await adminKey(env), new TextEncoder().encode(payload));
  return payload + "." + b64encode(new Uint8Array(signature));
}
async function verifyAdminToken(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ") || !env.CODELIST_SESSION_SECRET) return false;
  try {
    const parts = authorization.slice(7).split(".");
    if (parts.length !== 2) return false;
    if (!await crypto.subtle.verify("HMAC", await adminKey(env), b64decode(parts[1]), new TextEncoder().encode(parts[0]))) return false;
    const payload = JSON.parse(new TextDecoder().decode(b64decode(parts[0])));
    return payload.scope === "codelist" && Number(payload.exp) > Math.floor(Date.now() / 1000);
  } catch { return false; }
}
function sameSecret(left, right) {
  const a = new TextEncoder().encode(String(left));
  const b = new TextEncoder().encode(String(right));
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i] || 0) ^ (b[i] || 0);
  return diff === 0;
}
async function handleAdmin(request, env, url) {
  const origin = request.headers.get("Origin");
  if (!adminCorsHeaders(origin)) return new Response("Forbidden", { status: 403 });
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: adminCorsHeaders(origin) });
  if (url.pathname === "/admin/login" && request.method === "POST") {
    if (!env.CODELIST_PASSWORD || !env.CODELIST_SESSION_SECRET) return adminJson(request, { error: "Admin login is not configured." }, 503);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
    const ipHash = [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
    try {
      if (!await enforceRateLimit(env, "admin-login:" + ipHash, 5, Math.floor(Date.now() / 1000))) return adminJson(request, { error: "Too many login attempts. Try again in a minute." }, 429);
    } catch { return adminJson(request, { error: "Login is temporarily unavailable." }, 503); }
    let body;
    try {
      const raw = await request.text();
      if (raw.length > 2048) return adminJson(request, { error: "Invalid login request." }, 400);
      body = JSON.parse(raw);
    } catch { return adminJson(request, { error: "Invalid login request." }, 400); }
    if (!sameSecret(body?.password || "", env.CODELIST_PASSWORD)) return adminJson(request, { error: "Incorrect password." }, 401);
    return adminJson(request, { success: true, token: await createAdminToken(env), expiresIn: ADMIN_SESSION_SECONDS });
  }
  if (!await verifyAdminToken(request, env)) return adminJson(request, { error: "Your admin session has expired. Please sign in again." }, 401);
  if (url.pathname === "/admin/settings" && request.method === "GET") {
    try {
      const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'require_group_membership'").first();
      return adminJson(request, { requireGroupMembership: row ? String(row.value) !== "0" : true });
    } catch {
      return adminJson(request, { error: "Could not load developer settings." }, 503);
    }
  }
  if (url.pathname === "/admin/settings/group-membership" && request.method === "POST") {
    let body;
    try {
      const raw = await request.text();
      if (raw.length > 1024) return adminJson(request, { error: "Invalid settings request." }, 400);
      body = JSON.parse(raw);
    } catch { return adminJson(request, { error: "Invalid settings request." }, 400); }
    if (typeof body?.required !== "boolean") return adminJson(request, { error: "The required setting must be a boolean." }, 400);
    try {
      await env.DB.prepare(
        "INSERT INTO app_settings (key, value) VALUES ('require_group_membership', ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
      ).bind(body.required ? "1" : "0").run();
      return adminJson(request, { success: true, requireGroupMembership: body.required });
    } catch {
      return adminJson(request, { error: "Could not save developer settings." }, 503);
    }
  }
  if (request.method !== "GET") return adminJson(request, { error: "Method not allowed." }, 405);
  if (url.pathname === "/admin/history") {
    const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get("limit") || "50", 10) || 50));
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const [stats, page, total] = await Promise.all([
      env.DB.prepare("SELECT COUNT(*) AS total_builds, COALESCE(SUM(length(payload)), 0) AS payload_bytes, COALESCE(AVG(length(payload)), 0) AS average_bytes, COALESCE(MAX(length(payload)), 0) AS largest_bytes FROM builds").first(),
      env.DB.prepare("SELECT code, created_at, last_accessed, length(payload) AS payload_bytes, json_extract(payload, '$.userId') AS roblox_user_id FROM builds ORDER BY created_at DESC, code ASC LIMIT ? OFFSET ?").bind(limit, offset).all(),
      env.DB.prepare("SELECT COUNT(*) AS total FROM builds").first()
    ]);
    return adminJson(request, {
      stats: { totalBuilds: Number(stats?.total_builds || 0), payloadBytes: Number(stats?.payload_bytes || 0), averageBytes: Math.round(Number(stats?.average_bytes || 0)), largestBytes: Number(stats?.largest_bytes || 0) },
      items: page.results || [],
      pagination: { limit, offset, total: Number(total?.total || 0) },
      note: "Payload size measures stored build JSON only; database indexes and internal storage overhead are not included."
    });
  }
  if (url.pathname.startsWith("/admin/builds/") && url.pathname.endsWith("/raw")) {
    const code = url.pathname.slice("/admin/builds/".length, -"/raw".length).toUpperCase();
    if (code !== "BVBV") return adminJson(request, { error: "Raw JSON viewing is not enabled for this code." }, 403);
    const row = await env.DB.prepare("SELECT payload FROM builds WHERE code = ?").bind(code).first();
    if (!row) return adminJson(request, { error: "Build code was not found." }, 404);
    let payload;
    try { payload = JSON.parse(row.payload); } catch { return adminJson(request, { error: "Stored build JSON is invalid." }, 500); }
    return adminJson(request, { code, payload });
  }
  return adminJson(request, { error: "Admin route not found." }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/admin/")) return handleAdmin(request, env, url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
    if (request.method === "GET" && url.pathname === "/") {
      return json({
        service: "Independent F3X Import / Export API",
        status: "online",
        requiredGroupId: REQUIRED_GROUP_ID,
        endpoints: ["POST /api/builds", "GET /api/builds/:code", "GET /bt/export/:code"]
      });
    }
    if (request.method === "POST" && url.pathname === "/api/builds") return saveBuild(request, env);
    if (request.method === "POST" && url.pathname === "/bt/export") return saveBuild(request, env);
    const match = url.pathname.match(/^\/(?:api\/builds|bt\/export)\/([^/]+)$/);
    if (request.method === "GET" && match) return getBuild(match[1].toUpperCase(), request, env);
    return json({ error: "Route not found." }, 404);
  }
};
