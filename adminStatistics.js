// Pika 100: statistics for the administrator's panel (GET /api/admin/stats/*,
// behind requireAdmin). READ-ONLY: it calls two database functions that only
// select (macung migration 20261229120000_admin_statistics.sql). All counting is
// done in PostgreSQL; this file picks the days, keeps the answers for a few
// minutes and writes the CSV. Nothing here touches rooms, chips or the game.
const SUPABASE_URL = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const { cleanName, cleanIcon } = require("./adminMonitoring");

const ZONE = "Europe/Zurich";
const RANGES = ["today", "yesterday", "7d", "30d", "month", "lastMonth", "year", "all", "custom"];
const MAX_CUSTOM_DAYS = 1100;
const FIRST_DAY = "2026-01-01"; // before the game existed: nothing to ask for
const TTL = { overview: 60_000, period: 120_000, past: 300_000 };
const MIN_FRESH_MS = 10_000; // "Rifresko" asks the database at most this often

class StatsError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

// ── Days ────────────────────────────────────────────────────────────────────
// Only calendar days ("2026-12-22") are handled here; PostgreSQL turns them into
// moments in Europe/Zurich, so days of 23 and 25 hours are right.
const zurich = new Intl.DateTimeFormat("en-CA", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
const today = (t) => zurich.format(t);
const DAY = 86400000;
const num = (d) => Date.parse(d + "T00:00:00Z");
const str = (n) => new Date(n).toISOString().slice(0, 10);
const add = (d, n) => str(num(d) + n * DAY);
const monthStart = (d, n = 0) => str(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1 + n, 1));
const monthEnd = (d, n = 0) => add(monthStart(d, n + 1), -1);
const isDay = (d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(num(d)) && str(num(d)) === d;

// → {from, to, prevFrom, prevTo, cut}; from null = everything; cut = the period
// is still running, so the one before is compared up to the same time of day
function resolveRange({ range = "7d", from, to }, now = Date.now()) {
  const t = today(now);
  // the days just before, as many as in the period
  const span = (a, b) => { const n = (num(b) - num(a)) / DAY + 1; return { from: a, to: b, prevFrom: add(a, -n), prevTo: add(b, -n), cut: b === t }; };
  // the same day of the month before; a month that is too short is taken whole
  const sameDay = (first) => { const last = monthEnd(first), d = first.slice(0, 8) + t.slice(8); return d <= last ? { prevTo: d, cut: true } : { prevTo: last, cut: false }; };
  switch (range) {
    case "today": return span(t, t);
    case "yesterday": return span(add(t, -1), add(t, -1));
    case "7d": return span(add(t, -6), t);
    case "30d": return span(add(t, -29), t);
    case "month": { const first = monthStart(t, -1); return { from: monthStart(t), to: t, prevFrom: first, ...sameDay(first) }; }
    case "lastMonth": return { from: monthStart(t, -1), to: monthEnd(t, -1), prevFrom: monthStart(t, -2), prevTo: monthEnd(t, -2), cut: false };
    case "year": { const y = +t.slice(0, 4) - 1; return { from: t.slice(0, 5) + "01-01", to: t, prevFrom: `${y}-01-01`, ...sameDay(`${y}-${t.slice(5, 7)}-01`) }; }
    case "all": return { from: null, to: t, prevFrom: null, prevTo: null, cut: false };
    case "custom":
      if (!isDay(from) || !isDay(to) || from > to || to > t || from < FIRST_DAY || (num(to) - num(from)) / DAY >= MAX_CUSTOM_DAYS) throw new StatsError(400, "BAD_RANGE");
      return span(from, to);
    default: throw new StatsError(400, "BAD_RANGE");
  }
}

// ── Cache ───────────────────────────────────────────────────────────────────
// One question to the database at a time per key; errors are not kept.
class Cache {
  constructor({ now = Date.now, max = 60 } = {}) { this.now = now; this.max = max; this.rows = new Map(); }
  async get(key, ttl, fresh, load) {
    const hit = this.rows.get(key);
    if (hit?.loading) return hit.loading;
    if (hit && this.now() - hit.at < (fresh ? MIN_FRESH_MS : ttl)) return hit.value;
    const loading = load().then((value) => {
      this.rows.delete(key);
      this.rows.set(key, { at: this.now(), value });
      while (this.rows.size > this.max) this.rows.delete(this.rows.keys().next().value);
      return value;
    }, (e) => { this.rows.delete(key); throw e; });
    this.rows.set(key, { loading });
    return loading;
  }
}

// ── CSV ─────────────────────────────────────────────────────────────────────
// A text cell that a spreadsheet would run as a formula gets an apostrophe in
// front (also after spaces); numbers are written by us and stay numbers.
function csvCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  let s = String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  if (/^[\s\u00a0\ufeff]*[=+\-@\uff1d\uff0b\uff0d\uff20|%]/.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
  return /[";,\n\r\t]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
// ";" and the mark at the start: opens in columns, with ë and ç, in Excel here
const toCsv = (rows) => "\ufeff" + rows.map((r) => r.map(csvCell).join(";")).join("\r\n") + "\r\n";

const NO_DATA = "Nuk ka të dhëna të mjaftueshme";
const TABLES = { 1: "Bronze", 2: "Silver", 3: "Gold", 4: "Diamond", 5: "Elite" };
const WEEK = ["", "E hënë", "E martë", "E mërkurë", "E enjte", "E premte", "E shtunë", "E diel"];
const chips = (c) => (c === null || c === undefined ? null : Number(c) / 100);
const pct = (a, b) => (b > 0 ? Math.round((1000 * a) / b) / 10 : null);
const change = (m) => (m && m.prev > 0 && m.value !== null ? Math.round((1000 * (m.value - m.prev)) / m.prev) / 10 : null);
const SECTIONS = {
  summary(p) {
    const T = p.totals, C = p.chips, R = p.retention || {}, line = (n, m) => [n, m ? m.value : NO_DATA, m?.prev ?? null, change(m)];
    const one = (n, v) => [n, v ?? NO_DATA];
    const kept = (n, r) => [n, r ? pct(r.kept, r.eligible) : NO_DATA, null, null, r ? `${r.kept} nga ${r.eligible}` : null];
    const moved = (n, m, f = chips) => [n, m ? f(m.amount) : NO_DATA, null, null, m ? `${m.count} herë${m.partial ? ", jo gjithë periudha" : ""}` : null];
    return [["Treguesi", "Vlera", "Periudha e mëparshme", "Ndryshimi %", "Shënim"],
      line("Regjistrime të reja", T.registrations), line("Lojtarë aktivë", T.players), line("Raunde të përfunduara", T.rounds),
      line("Kohëzgjatja mesatare (sekonda)", T.avgDuration?.value === null ? null : T.avgDuration), line("Raunde për lojtar aktiv", T.roundsPerPlayer?.value === null ? null : T.roundsPerPlayer),
      one("Lojtarë aktivë të rinj", p.returning?.new), one("Lojtarë aktivë që rikthehen", p.returning?.returning),
      kept("Retention D1 %", R.d1), kept("Retention D7 %", R.d7), kept("Retention D30 %", R.d30),
      one("Mbyllje me Kënt", p.endings?.kent), one("Mbyllje me Maçung", p.endings?.macung), one("Fitore pa mbyllje", p.endings?.noClose),
      one("Dorëzime (veprime)", p.actions?.surrenders), one("Largime gjatë raundit (veprime)", p.actions?.left),
      one("Chips online në llogari (tani)", chips(C.total)), one("Bilanci mesatar online (tani)", chips(C.mean)), one("Bilanci median online (tani)", chips(C.median)),
      one("Chips të fituara nga lojërat", chips(C.won)), one("Chips të humbura nga lojërat", chips(C.lost)),
      moved("Bonuse ditore (të krijuara)", C.bonuses), moved("Shpërblime (të krijuara)", C.rewards), moved("Pamje kartash (të larguara)", C.cardBacks),
      moved("Pamje tavoline, chips OFFLINE", C.offlineDesigns, Number)];
  },
  days: (p) => [[p.unit === "month" ? "Muaji" : "Data", "Regjistrime", "Përdorues gjithsej", "Lojtarë aktivë", "Raunde"],
    ...p.series.map((x) => [p.unit === "month" ? x.d.slice(0, 7) : x.d, x.registrations, x.users, x.players ?? NO_DATA, x.rounds ?? NO_DATA])],
  hours: (p) => [["Dita", "Ora", "Raunde"], ...(p.hours ? p.hours.map(([d, h, n]) => [WEEK[d], `${String(h).padStart(2, "0")}:00`, n]) : [[NO_DATA]])],
  tables(p) {
    const all = (p.tables || []).reduce((n, x) => n + x.rounds, 0);
    return [["Tavolina", "Raunde", "Përqindja", "Lojtarë mesatarisht"], ...(p.tables ? p.tables.map((x) => [TABLES[x.id], x.rounds, pct(x.rounds, all), x.avgPlayers]) : [[NO_DATA]])];
  },
  players(p) {
    const K = p.rankings, out = [["Renditja", "Vendi", "Lojtari", "Raunde", "Fitore", "Fitore %", "Chips online", "Raportime"]];
    const list = (title, rows, f) => (rows ? rows.forEach((x, i) => out.push([title, i + 1, x.name || "Pa emër", ...f(x)])) : out.push([title, null, NO_DATA]));
    const played = (x) => [x.rounds, x.wins, pct(x.wins, x.rounds)];
    list("Më aktivët", K.active, played); list("Më shumë fitore", K.wins, played); list("Përqindja e fitoreve (min. 20 raunde)", K.winRate, played);
    list("Më shumë chips online (tani)", K.chips, (x) => [null, null, null, chips(x.balance)]);
    list("Më shumë raportime", K.reports, (x) => [null, null, null, null, x.reports]);
    return out;
  },
};

// ── The module ──────────────────────────────────────────────────────────────
function createStatistics({ report = () => {}, fetchFn = (...a) => fetch(...a), key = SERVICE_KEY, recording = process.env.GAME_HISTORY === "1", now = Date.now, timeoutMs = 15000 } = {}) {
  const cache = new Cache({ now });

  async function rpc(name, body) {
    if (!key) throw new StatsError(503, "UNAVAILABLE");
    let res;
    try {
      res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: "POST", headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const out = await res.json();
        if (out && typeof out === "object" && !Array.isArray(out)) return out;
      }
    } catch (e) {
      report("ERROR", "admin.stats", "statistics not read", { rpc: name, reason: e?.cause?.code || e?.code || e?.name });
      throw new StatsError(503, "UNAVAILABLE");
    }
    // 404 = the migration is not applied yet: the panel says that, not "no data"
    if (res.status === 404) throw new StatsError(501, "NOT_INSTALLED");
    report("ERROR", "admin.stats", "statistics not read", { rpc: name, status: res.status });
    throw new StatsError(503, "UNAVAILABLE");
  }

  // The day is in the key: "sot" of yesterday is not shown after midnight in Zurich
  const overview = (fresh) => cache.get("overview|" + today(now()), TTL.overview, fresh, () => rpc("macung_admin_stats_overview", { p_recording: recording }));

  function period(query, fresh) {
    const r = resolveRange(query, now());
    const past = r.to < today(now());
    return cache.get([r.from, r.to, r.prevFrom, r.prevTo, r.cut].join("|"), past ? TTL.past : TTL.period, fresh, async () => {
      const out = await rpc("macung_admin_stats_period", { p_from: r.from, p_to: r.to, p_prev_from: r.prevFrom, p_prev_to: r.prevTo, p_prev_cut: r.cut, p_recording: recording });
      for (const list of Object.values(out.rankings || {})) for (const x of list || []) { x.name = cleanName(x.name); x.icon = cleanIcon(x.icon); }
      return out;
    });
  }

  async function exportCsv(query) {
    const section = Object.hasOwn(SECTIONS, query.section || "") ? query.section : null;
    if (!section) throw new StatsError(400, "BAD_SECTION");
    const p = await period(query, false);
    const head = [["MAÇUNG – Statistikat"], ["Periudha", `${p.from} deri ${p.to} (Europe/Zurich)`],
      ["Historia e raundeve nga", p.since ? today(Date.parse(p.since)) : NO_DATA]];
    if (p.partial) head.push(["Kujdes", "Historia nuk e mbulon gjithë periudhën"]);
    return { filename: `macung-${{ summary: "permbledhja", days: "sipas-diteve", hours: "oraret", tables: "tavolinat", players: "renditjet" }[section]}-${p.from}-${p.to}.csv`, csv: toCsv([...head, [], ...SECTIONS[section](p)]) };
  }

  // GET only; one value per parameter (an array or an object is refused by the checks above)
  function mount(router) {
    const route = (path, f) => router.get(path, async (req, res) => {
      try { res.json(await f(req.query, req.query.fresh === "1")); }
      catch (e) {
        if (!(e instanceof StatsError)) throw e;
        res.status(e.status).json({ error: e.code });
      }
    });
    route("/stats/overview", (q, fresh) => overview(fresh));
    route("/stats/period", period);
    route("/stats/export", exportCsv);
  }
  return { mount, overview, period, exportCsv };
}

module.exports = { createStatistics, resolveRange, Cache, csvCell, toCsv, StatsError };
