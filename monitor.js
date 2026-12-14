// Pika 09: error monitoring. Every report is ONE line in the server log
// (Render → macung-server → Logs), starting with "[MONITOR]" and then JSON:
//   [MONITOR] {"t":"…","level":"ERROR","cat":"db.rpc","msg":"…","count":1,…}
// Levels: CRITICAL (chips lost/doubled, game stuck, server crash, lost round),
// ERROR (something did not work), WARNING (temporary / unusual).
// It only reports: it never changes the game. It never throws.
//
// Privacy: no passwords, emails, tokens, keys, room codes, cards or names.
// Rooms appear as a short ref that changes on every server start; accounts as
// the first 12 hex chars of sha256(user id) (the owner can find the account in
// Supabase: where left(encode(sha256(id::text::bytea),'hex'),12) = '<ref>').
// Limits: the same report (level+cat+msg) is written once per 10 minutes, the
// repeats are counted and written as one "repeated" line; at most 60 lines a
// minute in total (the rest is only counted). Same report = same level,
// category, text, room, account and round.
const crypto = require("crypto");

const LEVELS = ["CRITICAL", "ERROR", "WARNING"];
const WINDOW_MS = Number(process.env.MONITOR_WINDOW_MS) || 10 * 60 * 1000;
const MAX_PER_MIN = Number(process.env.MONITOR_MAX_PER_MIN) || 60;
const SALT = process.env.MONITOR_SALT || crypto.randomBytes(16).toString("hex");
let VERSION = "";
try { VERSION = require("./package.json").version; } catch { /* no version */ }
if (process.env.RENDER_GIT_COMMIT) VERSION += "+" + process.env.RENDER_GIT_COMMIT.slice(0, 7);

// Only these context fields are ever written; anything else is dropped.
const CTX_KEYS = new Set([
  "room", "user", "seat", "phase", "players", "pending", "round", "table", "event",
  "status", "rpc", "attempts", "expected", "got", "amount", "due", "balance", "where",
  "src", "v", "mode", "device", "browser", "os", "session", "page", "stack", "name",
  "missing", "duplicates", "seats", "current", "ms", "line", "reason", "kind",
  "op", "result", "requested",
]);

function scrub(value, max = 300) {
  let s = String(value ?? "");
  s = s
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>")
    .replace(/eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g, "<token>")
    .replace(/\b(bearer|apikey|token|key|password|secret|authorization)(["'\s:=]+)[^\s"',}]+/gi, "$1$2<hidden>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/[A-Za-z0-9_-]{32,}/g, "<long>")
    .replace(/([?&#][^\s=]+=)[^\s&#]+/g, "$1<x>");
  return s.length > max ? s.slice(0, max) + "…" : s;
}

const roomRef = (code) => (code ? "r" + crypto.createHmac("sha256", SALT).update(String(code)).digest("hex").slice(0, 8) : undefined);
const userRef = (id) => (id ? "u" + crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12) : undefined);

function cleanCtx(ctx) {
  const out = {};
  if (!ctx || typeof ctx !== "object") return out;
  for (const [k, v] of Object.entries(ctx)) {
    if (!CTX_KEYS.has(k) || v === undefined || v === null) continue;
    if (typeof v === "number") out[k] = Number.isFinite(v) ? v : String(v);
    else if (typeof v === "boolean") out[k] = v;
    else out[k] = scrub(Array.isArray(v) ? v.join(",") : v, k === "stack" ? 600 : 80);
  }
  return out;
}

const seen = new Map();       // key → {first, count, level, cat, msg, ctx}
const recentLines = [];       // last 200 reports (tests only; not served anywhere)
let minuteStart = 0, minuteCount = 0, dropped = 0;

function write(entry) {
  const now = Date.now();
  if (now - minuteStart >= 60000) {
    if (dropped > 0) {
      const d = dropped; dropped = 0; minuteStart = now; minuteCount = 0;
      write({ t: new Date().toISOString(), level: "WARNING", cat: "monitor.limit", msg: "reports dropped (over the per-minute limit)", count: d });
    }
    minuteStart = now; minuteCount = 0;
  }
  if (++minuteCount > MAX_PER_MIN) { dropped++; return; }
  const line = "[MONITOR] " + JSON.stringify(entry);
  recentLines.push(entry);
  if (recentLines.length > 200) recentLines.shift();
  if (entry.level === "WARNING") console.warn(line); else console.error(line);
}

function flushRepeats(force = false) {
  const now = Date.now();
  for (const [key, e] of seen) {
    if (!force && now - e.first < WINDOW_MS) continue;
    if (e.count > 1) write({ t: new Date().toISOString(), level: e.level, cat: e.cat, msg: e.msg, ...e.ctx, count: e.count - 1, repeated: true });
    seen.delete(key);
  }
}
const timer = setInterval(() => { try { flushRepeats(); } catch { /* never stop the game */ } }, Math.min(60000, WINDOW_MS));
if (timer.unref) timer.unref();

function report(level, cat, msg, ctx) {
  try {
    if (!LEVELS.includes(level)) level = "ERROR";
    cat = String(cat || "other").replace(/[^\w.-]/g, "").slice(0, 40) || "other";
    msg = scrub(msg instanceof Error ? msg.message : msg, 200);
    const c = cleanCtx(ctx);
    // Grouped per room / account / round too: a chips report for one account must
    // never hide the same report for another account
    const key = `${level}|${cat}|${msg}|${c.room || ""}|${c.user || ""}|${c.round ?? ""}`;
    const e = seen.get(key);
    if (e && Date.now() - e.first < WINDOW_MS) { e.count++; return; }
    if (e) { if (e.count > 1) write({ t: new Date().toISOString(), level, cat, msg, ...e.ctx, count: e.count - 1, repeated: true }); seen.delete(key); }
    if (seen.size >= 500) flushRepeats(true);
    seen.set(key, { first: Date.now(), count: 1, level, cat, msg, ctx: c });
    write({ t: new Date().toISOString(), level, cat, msg, ...c, v: c.v || VERSION, count: 1 });
  } catch { /* monitoring must never break the game */ }
}

// Short stack: first frames, file names only (no full paths, no query strings)
function shortStack(err) {
  if (!err || !err.stack) return undefined;
  return String(err.stack).split("\n").slice(1, 5)
    .map((l) => l.trim().replace(/\(?(\/|[A-Z]:\\)[^():]*[\\/]([^\\/():]+):(\d+):\d+\)?/g, "$2:$3")).join(" | ");
}

module.exports = { report, scrub, roomRef, userRef, shortStack, recent: () => recentLines.slice(), flushRepeats, VERSION };
