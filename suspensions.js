// Pika 99: administrative suspensions, the part the game uses. The database
// (macung_active_sanctions) says who is suspended now; nothing is remembered
// here, so a server restart, another device or the end of the time needs no
// extra step. Works only with ADMIN_MODERATION=1 (after the migration
// 20261228120000_admin_moderation.sql is applied); without it nobody is
// suspended and no extra request is made.
//
// A suspension stops NEW online play only: create, join and find a room, the
// next round and the rematch. A round that is running is played to its end like
// always (cards, turns, payments, reconnect). Offline play is not affected.
const { rpc } = require("./playerSafety");

const CATEGORIES = {
  cheating: "mashtrim gjatë lojës",
  collusion: "bashkëpunim i fshehtë mes lojtarëve",
  behavior: "sjellje e papërshtatshme",
  name_avatar: "emër ose avatar i papërshtatshëm",
  abuse: "keqpërdorim i sistemit",
  other: "shkelje e rregullave të lojës",
};

function timeLeft(seconds) {
  const min = Math.max(1, Math.ceil(seconds / 60)), h = Math.floor(min / 60), d = Math.floor(h / 24);
  if (d) return `${d} ditë${h % 24 ? ` e ${h % 24} orë` : ""}`;
  return h ? `${h} orë${min % 60 ? ` e ${min % 60} min` : ""}` : `${min} min`;
}

// What the player is told: a fixed sentence and the end. Never the
// administrator's own words, who did it or who reported.
function suspendedAnswer(s, now = Date.now()) {
  const left = s.secondsLeft;
  const end = left === null ? "Pezullimi vlen deri në një vendim të ri." : `Përfundon pas ${timeLeft(left)}.`;
  return {
    error: `Llogaria jote është pezulluar nga loja online. Arsyeja: ${CATEGORIES[s.category] || CATEGORIES.other}. ${end} Loja kundër kompjuterit mbetet e hapur.`,
    code: "SUSPENDED",
    category: s.category in CATEGORIES ? s.category : "other",
    until: left === null ? null : Math.round(now + left * 1000),
  };
}

function createSuspensions({ enabled = process.env.ADMIN_MODERATION === "1", fetchFn = fetch, report = () => {} } = {}) {
  // → {ok: true, active: Map(userId → {category, secondsLeft})} or {ok: false} (could not be read)
  async function read(ids) {
    const users = [...new Set(ids.filter(Boolean))];
    if (!enabled || !users.length) return { ok: true, active: new Map() };
    let rows = null;
    try { rows = await rpc("macung_active_sanctions", { p_users: users }, fetchFn); } catch { /* below */ }
    if (!Array.isArray(rows)) {
      report("ERROR", "admin.suspension", "suspensions could not be read", {});
      return { ok: false, active: new Map() };
    }
    return { ok: true, active: new Map(rows.map(r => [r.user_id, { category: r.category, secondsLeft: typeof r.seconds_left === "number" ? r.seconds_left : null }])) };
  }
  // One account: {ok, answer}; answer = what to tell the player, or null when free
  async function of(userId) {
    const r = await read([userId]);
    const s = r.active.get(userId);
    return { ok: r.ok, answer: s ? suspendedAnswer(s) : null };
  }
  return { enabled, read, of };
}

module.exports = { createSuspensions, suspendedAnswer, timeLeft, CATEGORIES };
