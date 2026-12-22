// Pika 97: private administration API (/api/admin/*).
//
// Who is an administrator: only the account whose Supabase id (checked by
// Supabase for every request, chips.js verifyAccount) equals ADMIN_USER_ID in
// Render → Environment. Nothing the browser says about itself (email, name,
// user_metadata, a flag) is used. Default deny: without a valid ADMIN_USER_ID
// nobody gets in; the game itself is not affected.
//
// Every route of this router is behind requireAdmin, also the ones added later:
// add them only at the marked place in createAdminRouter().
//
// Answers: 200 · 401 no/invalid/expired/anonymous session · 403 other account ·
// 429 too many requests · 503 the check could not be done or is not configured.
// Never logged: tokens, the configured id, addresses, account details (an
// account appears only as monitor.userRef, like everywhere else in the log).
const express = require("express");
const { createModerationRouter } = require("./adminModeration");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL = "00000000-0000-0000-0000-000000000000";
const MAX_TOKEN = 8192;

// The configured administrator, or null (missing, or not one single UUID)
function adminUserId(env = process.env) {
  const id = String(env.ADMIN_USER_ID ?? "").trim().toLowerCase();
  return UUID.test(id) && id !== NIL ? id : null;
}

function bearerToken(header) {
  const m = typeof header === "string" ? /^Bearer +([^\s,]+)$/i.exec(header.trim()) : null;
  return m && m[1].length <= MAX_TOKEN ? m[1] : null;
}

// Fixed window counter. Two uses: per address, and one for all addresses
// together (x-forwarded-for can be forged, so the first alone is not enough
// to protect Supabase from a flood of checks).
class RateLimiter {
  constructor({ max, windowMs, now = Date.now, maxKeys = 5000 }) {
    this.max = max; this.windowMs = windowMs; this.now = now; this.maxKeys = maxKeys;
    this.hits = new Map();
  }
  // 0 = allowed, otherwise seconds to wait
  hit(key) {
    const t = this.now();
    let h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) {
      if (!h && this.hits.size >= this.maxKeys) this.sweep(t);
      h = { start: t, n: 0 };
      this.hits.set(key, h);
    }
    if (++h.n <= this.max) return 0;
    return Math.max(1, Math.ceil((h.start + this.windowMs - t) / 1000));
  }
  sweep(t) {
    for (const [k, h] of this.hits) if (t - h.start >= this.windowMs) this.hits.delete(k);
    if (this.hits.size >= this.maxKeys) this.hits.clear();
  }
}

const positive = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);

// Same address rule as the rest of the server (Render's proxy: first entry)
function requestAddress(req) {
  const fwd = req.headers["x-forwarded-for"];
  return (typeof fwd === "string" && fwd.split(",")[0].trim()) || req.socket?.remoteAddress || "?";
}

function createAdminGuards({ verifyAccount, report, userRef, env = process.env, now = Date.now, log = console.log }) {
  const adminId = adminUserId(env);
  if (!adminId) {
    log(`ADMIN_USER_ID ${String(env.ADMIN_USER_ID ?? "").trim() ? "nuk është UUID e vlefshme" : "mungon"} — /api/admin refuzon çdo qasje (loja nuk preket).`);
  }
  const windowMs = positive(env.ADMIN_RATE_WINDOW_MS, 5 * 60 * 1000);
  const perAddress = new RateLimiter({ max: positive(env.ADMIN_RATE_MAX, 120), windowMs, now });
  const overall = new RateLimiter({ max: positive(env.ADMIN_RATE_MAX_TOTAL, 600), windowMs, now });
  let grantedAt = -Infinity;

  const deny = (res, status, code, extra) => res.status(status).json({ error: code, ...extra });

  function noStore(req, res, next) {
    res.set("Cache-Control", "no-store");
    next();
  }

  function rateLimit(req, res, next) {
    // over its own limit → does not use up the shared one
    const wait = perAddress.hit(requestAddress(req)) || overall.hit("all");
    if (!wait) return next();
    report("WARNING", "admin.access", "admin request refused: too many requests", { status: 429 });
    res.set("Retry-After", String(wait));
    return deny(res, 429, "RATE_LIMITED", { retryAfter: wait });
  }

  // Goes on only for the administrator; every other outcome ends here
  async function requireAdmin(req, res, next) {
    const token = bearerToken(req.headers.authorization);
    if (!token) {
      report("WARNING", "admin.access", "admin request refused: no session", { status: 401 });
      return deny(res, 401, "AUTH_REQUIRED");
    }
    let v;
    try { v = await verifyAccount(token); } catch { v = null; }
    if (v?.status === "invalid") {
      report("WARNING", "admin.access", "admin request refused: invalid, expired or anonymous session", { status: 401 });
      return deny(res, 401, "AUTH_REQUIRED");
    }
    if (v?.status !== "ok" || typeof v.userId !== "string") return deny(res, 503, "UNAVAILABLE");
    if (!adminId) {
      report("ERROR", "admin.config", "ADMIN_USER_ID missing or not valid: admin access is closed", { status: 503 });
      return deny(res, 503, "UNAVAILABLE");
    }
    if (v.userId.toLowerCase() !== adminId) {
      report("WARNING", "admin.access", "admin request refused: not an administrator", { status: 403, user: userRef(v.userId) });
      return deny(res, 403, "FORBIDDEN");
    }
    if (now() - grantedAt >= windowMs) { grantedAt = now(); log("[ADMIN] access granted", userRef(v.userId)); }
    req.admin = { userId: v.userId };
    return next();
  }

  return { noStore, rateLimit, requireAdmin };
}

function createAdminRouter(deps) {
  const { noStore, rateLimit, requireAdmin } = createAdminGuards(deps);
  const router = express.Router();
  // Before every route, in this order. A request body is read only after the
  // account was checked.
  router.use(noStore, rateLimit, requireAdmin, express.json({ limit: "16kb" }));

  router.get("/me", (req, res) => res.json({ admin: true }));
  // Pika 98: players online and tables (adminMonitoring.js), read-only
  if (deps.monitoring) router.get("/monitoring", async (req, res) => res.json(await deps.monitoring()));
  // Pika 99: accounts, suspensions, reports, audit log (adminModeration.js)
  if (deps.moderation) router.use(createModerationRouter({ ...deps.moderation, report: deps.report, userRef: deps.userRef,
    limiter: new RateLimiter({ max: positive((deps.env || process.env).ADMIN_ACTION_MAX, 30), windowMs: 5 * 60 * 1000 }) }));
  // Pika 100: statistics (adminStatistics.js), read-only
  if (deps.statistics) deps.statistics.mount(router);
  // ↓ later admin routes go here, never above router.use(…)

  router.use((req, res) => res.status(404).json({ error: "NOT_FOUND" }));
  // Errors: no message or stack in the answer
  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err?.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) deps.report("ERROR", "admin.error", "admin route failed: " + (err && err.message), { status });
    return res.status(status).json({ error: status === 500 ? "SERVER_ERROR" : "BAD_REQUEST" });
  });
  return router;
}

module.exports = { createAdminRouter, createAdminGuards, adminUserId, bearerToken, RateLimiter };
