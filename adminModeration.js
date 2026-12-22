// Pika 99: accounts, suspensions, reports and the audit log for the
// administrator. Mounted by admin.js behind requireAdmin (every request is
// authorised there first); the administrator's id is always req.admin.userId,
// never something from the request. The database functions
// (20261228120000_admin_moderation.sql) write a measure and its log entry in
// one transaction and accept each requestId once.
//
// There is no way here to change chips, statistics, roles, passwords or the
// log, or to delete an account. Searches are sent in the body (POST), so an
// email never ends up in a web address or an access log.
const express = require("express");
const { cleanName } = require("./adminMonitoring");
const { CATEGORIES } = require("./suspensions");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAGE = 25, MAX_PAGE = 10000;
const HOUR = 3600, YEAR = 365 * 24 * HOUR;

const bad = () => Object.assign(new Error("bad request"), { status: 400 });
const need = ok => { if (!ok) throw bad(); };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// The body must be an object with exactly these fields: name → check(value).
// A field that is not sent is checked as undefined.
function fields(body, shape) {
  need(body && typeof body === "object" && !Array.isArray(body));
  need(Object.keys(body).every(k => own(shape, k)));
  const out = {};
  for (const [k, check] of Object.entries(shape)) out[k] = check(body[k]);
  return out;
}
const oneOf = (...list) => v => { need(list.includes(v)); return v; };
const optional = check => v => (v === undefined || v === null ? null : check(v));
const uuid = v => { need(typeof v === "string" && UUID.test(v)); return v; };
const whole = (min, max) => v => { need(Number.isSafeInteger(v) && v >= min && v <= max); return v; };
// Text a person typed: control characters out, length counted after trimming
const text = (min, max) => v => {
  need(typeof v === "string" && v.length <= max * 2);
  const s = v.replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  need(s.length >= min && s.length <= max);
  return s;
};
const page = v => (v === undefined ? 1 : whole(1, MAX_PAGE)(v));
const digits = v => { need(typeof v === "string" && /^[1-9]\d{0,14}$/.test(v)); return Number(v); };
// Only these keys, each once, in the address
function query(req, shape) {
  const q = { ...req.query };
  if (own(q, "page")) q.page = digits(q.page);
  return fields(q, { ...shape, page });
}

const STATUSES = ["open", "reviewing", "resolved", "dismissed"];
const ACTIONS = ["suspend", "unsuspend", "report_status", "report_note"];
// What the database refused → HTTP status
const REFUSED = { SELF: 409, CONFLICT: 409, ALREADY_SUSPENDED: 409, NOT_SUSPENDED: 409, DUPLICATE_OPEN: 409, NOT_FOUND: 404, BAD_DURATION: 400, NOTE_REQUIRED: 400 };

// Names may hold an email typed as a name: hidden like in the live lists
function cleaned(v) {
  if (Array.isArray(v)) return v.map(cleaned);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "name" ? cleanName(x) : cleaned(x)]));
}

// deps: onlineIds() → Set of account ids connected now; onSuspended(userId);
// limiter: admin.js RateLimiter for the actions
function createModerationRouter({ enabled = process.env.ADMIN_MODERATION === "1", onlineIds = () => new Set(), onSuspended = () => {}, limiter, report, userRef, log = console.log, fetchFn = fetch }) {
  const router = express.Router();
  router.use(["/users", "/sanctions", "/reports", "/audit"], (req, res, next) => (enabled && SERVICE_KEY ? next() : res.status(503).json({ error: "NOT_ENABLED" })));

  async function db(name, body) {
    let status = "network";
    try {
      const r = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: "POST", headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      });
      if (r.ok) return await r.json();
      status = r.status;
    } catch { /* below */ }
    // never the database's message: it can hold what was typed
    report("ERROR", "admin.db", `admin database call failed: ${name}`, { rpc: name, status });
    throw Object.assign(new Error("unavailable"), { unavailable: true });
  }
  const route = fn => async (req, res, next) => {
    try { await fn(req, res); }
    catch (e) { if (e?.unavailable) res.status(503).json({ error: "UNAVAILABLE" }); else next(e); }
  };
  const list = (p, data) => {
    if (!data || !Array.isArray(data.rows) || !Number.isInteger(data.total)) throw Object.assign(new Error("unavailable"), { unavailable: true });
    return cleaned({ ...data, page: p, pageSize: PAGE });
  };
  const slice = p => ({ p_limit: PAGE, p_offset: (p - 1) * PAGE });
  const found = (res, data) => (data ? data : void res.status(404).json({ error: "NOT_FOUND" }));

  // ── Reading ──
  router.post("/users/search", route(async (req, res) => {
    const q = fields(req.body, { search: v => (v === undefined || v === "" ? "" : text(0, 100)(v)), status: oneOf("all", "active", "suspended", "online", "offline"),
      sort: oneOf("registered", "active", "chips", "reports"), desc: v => { need(typeof v === "boolean"); return v; }, page });
    const online = onlineIds();
    const data = list(q.page, await db("macung_admin_users", { p_search: q.search, p_status: q.status, p_sort: q.sort, p_desc: q.desc, ...slice(q.page), p_online: [...online] }));
    for (const u of data.rows) u.online = online.has(u.id);
    res.json(data);
  }));
  router.get("/users/:id", route(async (req, res) => {
    const id = uuid(req.params.id);
    const u = found(res, await db("macung_admin_user", { p_user: id }));
    if (u) res.json({ ...cleaned(u), online: onlineIds().has(id), self: id === req.admin.userId.toLowerCase() });
  }));
  router.get("/users/:id/games", route(async (req, res) => {
    const id = uuid(req.params.id), q = query(req, {});
    res.json(list(q.page, await db("macung_admin_user_games", { p_user: id, ...slice(q.page) })));
  }));
  router.get("/sanctions", route(async (req, res) => {
    const q = query(req, { state: optional(oneOf("active", "expired", "lifted")) });
    res.json(list(q.page, await db("macung_admin_sanctions", { p_state: q.state, ...slice(q.page) })));
  }));
  router.get("/reports", route(async (req, res) => {
    const q = query(req, { status: optional(oneOf(...STATUSES)), target: optional(uuid) });
    res.json(list(q.page, await db("macung_admin_reports", { p_status: q.status, p_target: q.target, ...slice(q.page) })));
  }));
  router.get("/reports/:id", route(async (req, res) => {
    const r = found(res, await db("macung_admin_report", { p_report: digits(req.params.id) }));
    if (r) res.json(cleaned(r));
  }));
  router.get("/audit", route(async (req, res) => {
    const q = query(req, { action: optional(oneOf(...ACTIONS)), target: optional(uuid) });
    res.json(list(q.page, await db("macung_admin_audit_list", { p_target: q.target, p_report: null, p_action: q.action, ...slice(q.page) })));
  }));

  // ── Actions ──
  const actionLimit = (req, res, next) => {
    const wait = limiter.hit(req.admin.userId);
    if (!wait) return next();
    res.set("Retry-After", String(wait));
    return res.status(429).json({ error: "RATE_LIMITED", retryAfter: wait });
  };
  const action = (path, name, prepare, after) => router.post(path, actionLimit, route(async (req, res) => {
    const args = prepare(req);
    const r = await db(name, { p_admin: req.admin.userId, ...args });
    if (r?.ok === true) {
      if (!r.replayed) log(`[ADMIN] ${name}`, args.p_user ? userRef(args.p_user) : `report ${args.p_report}`);
      after?.(args);
      return res.json({ ok: true });
    }
    if (!r || !own(REFUSED, r.error)) throw Object.assign(new Error("unavailable"), { unavailable: true });
    return res.status(REFUSED[r.error]).json({ error: r.error });
  }));

  action("/users/:id/suspend", "macung_admin_suspend", req => {
    const b = fields(req.body, { requestId: uuid, category: oneOf(...Object.keys(CATEGORIES)), reason: text(3, 1000), reportId: optional(whole(1, 1e15)),
      seconds: v => (v === null ? null : whole(HOUR, YEAR)(v)) }); // null, said on purpose = without an end
    return { p_user: uuid(req.params.id), p_category: b.category, p_reason: b.reason, p_seconds: b.seconds, p_forever: b.seconds === null, p_report: b.reportId, p_request: b.requestId };
  }, args => onSuspended(args.p_user));
  action("/users/:id/unsuspend", "macung_admin_unsuspend", req => {
    const b = fields(req.body, { requestId: uuid, reason: text(3, 1000) });
    return { p_user: uuid(req.params.id), p_reason: b.reason, p_request: b.requestId };
  });
  action("/reports/:id", "macung_admin_report_update", req => {
    const b = fields(req.body, { requestId: uuid, from: optional(oneOf(...STATUSES)), status: optional(oneOf(...STATUSES)), note: optional(text(0, 2000)) });
    need((b.status === null) === (b.from === null));
    return { p_report: digits(req.params.id), p_from: b.from, p_status: b.status, p_note: b.note || null, p_request: b.requestId };
  });
  return router;
}

module.exports = { createModerationRouter };
