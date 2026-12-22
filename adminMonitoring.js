// Pika 98: what is happening right now — players online and tables — for the
// administrator's panel (GET /api/admin/monitoring, behind requireAdmin).
//
// Read-only: it looks at `rooms` and `presence` and changes nothing. The answer
// is built field by field (never a room or a player object), so cards, deck,
// turns, room codes, seat tokens, socket ids, addresses, emails and account ids
// cannot get into it. Tables and players carry an id made only for the panel:
// it says nothing about the room code or the account and changes when the
// server restarts.
const crypto = require("crypto");
const { onlineAccounts } = require("./presence");

const SUPABASE_URL = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PLAYERS = 2000, MAX_TABLES = 1000; // rows in one answer; the totals always count everyone
const SEATS = 4;

// ── Names and avatars ───────────────────────────────────────────────────────
// One query for many accounts, kept for a few minutes: a refresh every 10 s
// normally asks Supabase nothing about the players.
class ProfileCache {
  constructor({ fetchFn = (...a) => fetch(...a), key = SERVICE_KEY, ttlMs = 5 * 60000, retryMs = 30000, max = 5000, batch = 100, maxBatches = 5, timeoutMs = 3000, now = Date.now } = {}) {
    Object.assign(this, { fetchFn, key, ttlMs, retryMs, max, batch, maxBatches, timeoutMs, now });
    this.rows = new Map();  // account id → { name, icon, at }
    this.loading = null;
    this.pauseUntil = 0;
  }
  get(id) { return this.rows.get(id) || null; }

  // Loads what is missing or old. Never throws: without an answer the names
  // from the tables are used, and Supabase is left alone for retryMs.
  async ensure(ids) {
    if (this.loading) return this.loading; // shared: the rest comes with the next refresh
    const t = this.now();
    if (!this.key || t < this.pauseUntil) return;
    const want = ids.filter(id => UUID.test(id) && !(t - this.rows.get(id)?.at < this.ttlMs)).slice(0, this.batch * this.maxBatches);
    if (!want.length) return;
    const parts = [];
    for (let i = 0; i < want.length; i += this.batch) parts.push(want.slice(i, i + this.batch));
    this.loading = Promise.all(parts.map(p => this.load(p)))
      .catch(() => { this.pauseUntil = this.now() + this.retryMs; })
      .finally(() => { this.loading = null; });
    return this.loading;
  }
  async load(ids) {
    const res = await this.fetchFn(`${SUPABASE_URL}/rest/v1/profiles?select=id,name,icon&id=in.(${ids.join(",")})`, {
      headers: { apikey: this.key, Authorization: `Bearer ${this.key}` }, signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error("profiles " + res.status);
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error("profiles");
    const found = new Map(rows.map(r => [r?.id, r]));
    for (const id of ids) {
      const r = found.get(id);
      this.rows.delete(id);
      this.rows.set(id, { name: cleanName(r?.name), icon: cleanIcon(r?.icon), at: this.now() });
    }
    while (this.rows.size > this.max) this.rows.delete(this.rows.keys().next().value);
  }
}

// An email typed as a name is not shown
function cleanName(v) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "").trim();
  return !s || /\S+@\S+/.test(s) ? null : s.slice(0, 40);
}
const cleanIcon = v => (typeof v === "string" && v && !/[\w:/.@]/.test(v) ? v.slice(0, 16) : null);

// ── States ──────────────────────────────────────────────────────────────────
// Same meaning as friendPresence.statuses: only a connected player who is still
// in a running round is "playing".
function seatStatus(r, p, pending) {
  if (p.disconnected) return "reconnecting"; // the place is kept for them
  if (!pending && r.started && !r.roundEnded) return r.surrendered.has(p.seat) ? "surrendered" : "playing";
  return "waiting";
}
// "ended" = the result is shown and nobody has answered yet;
// "next"  = at least one player accepted the next round
function tableStatus(r) {
  if (!r.started) return "waiting";
  if (!r.roundEnded) return "playing";
  return r.readyVotes?.size > 0 ? "next" : "ended";
}
// An account at more than one table is shown once, with its most active place
const RANK = { online: 0, waiting: 1, reconnecting: 2, playing: 3 };
const seconds = (from, t) => (Number.isFinite(from) && from > 0 && t >= from ? Math.floor((t - from) / 1000) : null);

function createMonitoring({ rooms, presence, tables, profiles = new ProfileCache(), now = Date.now, secret = crypto.randomBytes(32) }) {
  const ref = (kind, v) => kind + crypto.createHmac("sha256", secret).update(kind + v).digest("hex").slice(0, 10);

  return async function monitoring() {
    // Which accounts are here now, then their names, then everything is read in
    // one go (no await in between), so counts, players and tables agree.
    const ids = new Set();
    for (const s of presence.sockets.values()) if (s.userId) ids.add(s.userId);
    for (const r of Object.values(rooms)) for (const p of [...r.players, ...r.pending]) if (p.userId) ids.add(p.userId);
    await profiles.ensure([...ids]);

    const t = now();
    const people = new Map(); // account id → { connected, since, status, table, seatName }
    const person = id => {
      let x = people.get(id);
      if (!x) people.set(id, x = { connected: false, since: null, status: "online", table: null, seatName: null });
      return x;
    };
    for (const s of presence.sockets.values()) {
      if (!s.userId) continue;
      const x = person(s.userId);
      if (s.at && (x.since === null || s.at < x.since)) x.since = s.at; // several tabs: the oldest one still open
    }
    const accounts = people.size;

    const list = [];
    for (const r of Object.values(rooms)) {
      if (!r.players.length && !r.pending.length) continue;
      const id = ref("T", r.uid);
      const cfg = tables.find(x => x.id === r.tableId) || tables[0]; // same rule as the game
      const status = tableStatus(r);
      const seat = (p, pending) => {
        const st = seatStatus(r, p, pending);
        if (p.userId) {
          const x = person(p.userId);
          const mine = st === "surrendered" ? "waiting" : st;
          if (!x.table || RANK[mine] > RANK[x.status]) { x.status = mine; x.table = { id, category: cfg.id }; x.seatName = p.name; }
        }
        const prof = p.userId ? profiles.get(p.userId) : null;
        return { seat: p.seat, name: prof?.name || cleanName(p.name), icon: prof?.icon || null, status: st };
      };
      const players = [...r.players.map(p => seat(p, false)), ...r.pending.map(p => seat(p, true))].sort((a, b) => a.seat - b.seat);
      list.push({
        id, category: cfg.id,
        fees: { surrender: cfg.surrender, kent: cfg.kent, macung: cfg.macung },
        status, seats: SEATS, players,
        round: r.started ? r.roundNum : null,
        roundSeconds: status === "playing" ? seconds(r.dealAt, t) : null, // since the cards were dealt
      });
    }

    for (const id of onlineAccounts(presence, rooms)) person(id).connected = true;
    const players = [...people].map(([id, x]) => {
      const prof = profiles.get(id);
      return { id: ref("P", id), name: prof?.name || cleanName(x.seatName), icon: prof?.icon || null,
        status: x.status, connected: x.connected, table: x.table, connectedSeconds: seconds(x.since, t) };
    });
    const count = (a, f) => a.reduce((n, x) => n + (f(x) ? 1 : 0), 0);
    const summary = {
      online: count(players, p => p.connected),
      playing: count(players, p => p.status === "playing"),
      waiting: count(players, p => p.status === "waiting"),
      reconnecting: count(players, p => p.status === "reconnecting"),
      players: players.length,
      guests: Math.max(0, presence.count() - accounts), // the public number without the accounts
      activeTables: count(list, x => x.status !== "waiting"),
      waitingTables: count(list, x => x.status === "waiting"),
      tables: list.length,
    };
    players.sort((a, b) => (RANK[b.status] - RANK[a.status]) || (a.name || "\uffff").localeCompare(b.name || "\uffff"));
    return { at: t, summary, players: players.slice(0, MAX_PLAYERS), tables: list.slice(0, MAX_TABLES) };
  };
}

module.exports = { createMonitoring, ProfileCache, cleanName, cleanIcon, MAX_PLAYERS, MAX_TABLES };
