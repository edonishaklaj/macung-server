// Online chips live in Supabase (profiles.balance, in euro cents: 50 = €0.50). Players' browsers can't
// change them; only this server can, with the service_role key, through the
// apply_online_chips() database function. Guests (no account) aren't saved.
const { report } = require("./monitor");
const SUPABASE_URL = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";

if (!SERVICE_KEY) console.warn("SUPABASE_SERVICE_ROLE_KEY mungon — chips online nuk ruhen.");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Account id for a player's Supabase access token, or null (guest / invalid token)
async function verifyUser(accessToken, fetchFn = fetch) {
  if (!SERVICE_KEY || typeof accessToken !== "string" || !accessToken) return null;
  try {
    const res = await fetchFn(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      // 401/403 = expired or wrong token (normal: plays as guest); anything else is the database
      if (res.status !== 401 && res.status !== 403) report("ERROR", "auth.verify", "account check failed — player continues as guest", { status: res.status });
      return null;
    }
    const user = await res.json();
    return typeof user?.id === "string" && UUID.test(user.id) ? user.id : null;
  } catch (e) {
    console.log("verifyUser:", e.message);
    report("ERROR", "auth.verify", "account check failed (database unreachable) — player continues as guest", { reason: e?.cause?.code || e?.code || e?.message });
    return null;
  }
}

// Online play needs an account checked by Supabase. Unlike verifyUser (which
// treats every problem as "guest", used by the /presence counter), this tells
// apart why a token was not accepted:
//   {status:"ok", userId}  – a real (not anonymous) account
//   {status:"invalid"}     – no token, wrong or expired token, or the token
//                            belongs to an anonymous account → log in again
//   {status:"unavailable"} – the check itself could not be done (Supabase not
//                            reached, its error, no service key) → try again
// Never logs the token or the account's details.
async function verifyAccount(accessToken, fetchFn = fetch) {
  if (typeof accessToken !== "string" || !accessToken) return { status: "invalid" };
  if (!SERVICE_KEY) return { status: "unavailable" };
  let res;
  try {
    res = await fetchFn(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    report("ERROR", "auth.verify", "account check failed (auth service unreachable) — online entry refused, player may retry", { reason: e?.cause?.code || e?.code || e?.name });
    return { status: "unavailable" };
  }
  // 401/403 = expired or wrong token; 400/404/422 = a token Supabase does not accept (e.g. user deleted)
  if (res.status === 401 || res.status === 403 || res.status === 400 || res.status === 404 || res.status === 422) return { status: "invalid" };
  if (!res.ok) {
    report("ERROR", "auth.verify", "account check failed — online entry refused, player may retry", { status: res.status });
    return { status: "unavailable" };
  }
  let user;
  try { user = await res.json(); }
  catch (e) { report("ERROR", "auth.verify", "account check answer unreadable", {}); return { status: "unavailable" }; }
  if (typeof user?.id !== "string" || !UUID.test(user.id)) return { status: "invalid" };
  if (user.is_anonymous === true) return { status: "invalid", anonymous: true };
  return { status: "ok", userId: user.id };
}

// Korrigjimi 01: every money call ends in one of three states:
//   ok      – the database confirmed it (and its answer was read)
//   failed  – it surely changed nothing (server not reached, or refused it:
//             a 4xx answer, the function's transaction was rolled back)
//   unknown – it may or may not be saved: a 5xx/408 answer (it can come from a
//             proxy after the database already saved it), a timeout, a cut
//             connection, or a success whose answer could not be read.
// "unknown" is never retried with the old database functions (it could pay
// twice). With CHIPS_IDEMPOTENT=1 (after the migration
// 20261214120000_chips_idempotency.sql is applied) every call carries an
// operation id (op); the database saves each op once and answers a repeat
// with the first result, so then unknown/429/unreachable are retried safely.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
const RETRY_DELAYS = String(process.env.CHIPS_RETRY_MS || "300,1000,3000").split(",").map(Number);
const TIMEOUT_MS = Number(process.env.CHIPS_TIMEOUT_MS) || 15000;
const IDEMPOTENT = process.env.CHIPS_IDEMPOTENT === "1";
// The whole round in one database transaction (settle_online_round). It uses the
// saved operations, so it only works together with CHIPS_IDEMPOTENT=1.
const ATOMIC = process.env.CHIPS_ATOMIC === "1" && IDEMPOTENT;
if (process.env.CHIPS_ATOMIC === "1" && !IDEMPOTENT) report("ERROR", "chips.config", "CHIPS_ATOMIC=1 needs CHIPS_IDEMPOTENT=1 — ignored, rounds are paid step by step", {});

function classifyStatus(status) {
  if (status === 408 || status >= 500) return "unknown";
  return "failed"; // 4xx: refused, nothing saved (429 = not processed, may try again)
}

// once: the function itself is safe to repeat (its own id is in the body)
async function callRpc(name, body, fetchFn, label, op, once = false) {
  const idem = once || (IDEMPOTENT && !!op);
  const fn = idem && !once ? name + "_once" : name;
  const payload = idem && !once ? { p_op: op, ...body } : body;
  let lastStatus, sawUnknown = false;
  for (let attempt = 0; ; attempt++) {
    let state, retry = false;
    try {
      const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) {
        // a function that returns nothing (record_online_round) may answer 204 with no body
        if (res.status === 204) return { status: "ok", data: null, op };
        try { return { status: "ok", data: await res.json(), op }; }
        catch (e) { lastStatus = "unreadable"; state = "unknown"; }
      } else {
        lastStatus = res.status;
        console.log(`${label}:`, res.status, await res.text().catch(() => ""));
        state = classifyStatus(res.status);
        retry = res.status === 429 || (idem && state === "unknown");
      }
    } catch (e) {
      const code = e?.cause?.code || e?.code || e?.name || "network";
      lastStatus = code;
      console.log(`${label}:`, e.message);
      state = NOT_SENT.has(code) ? "failed" : "unknown";
      retry = state === "failed" || idem;
    }
    if (state === "unknown") sawUnknown = true;
    if (!retry || attempt >= RETRY_DELAYS.length) {
      const status = sawUnknown ? "unknown" : "failed";
      // Pika 09: chips/stats change not confirmed, even after trying again
      report("ERROR", "db.rpc", `database call ${status}: ${name}`, { rpc: name, attempts: attempt + 1, status: lastStatus, result: status, op });
      return { status, data: null, op, code: lastStatus };
    }
    report("WARNING", "db.retry", `database call retried: ${name}`, { rpc: name, status: lastStatus, op });
    await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
  }
}

const parseBalance = (d) => (Number.isInteger(d) ? d : Number.isInteger(d?.balance) ? d.balance : null);

// Adds delta (may be negative) to the account's online chips.
// Returns {status, balance}; balance is null unless status is "ok".
async function applyChips(userId, delta, fetchFn = fetch, op) {
  if (!SERVICE_KEY || !userId || !Number.isInteger(delta) || delta === 0) return { status: "skipped", balance: null };
  const out = await callRpc("apply_online_chips", { p_user: userId, p_delta: delta }, fetchFn, "applyChips", op);
  if (out.status !== "ok") return { status: out.status, balance: null };
  const balance = parseBalance(out.data);
  // saved, but the answer is not what we expect → we can't say how much
  return balance === null ? { status: "unknown", balance: null } : { status: "ok", balance };
}

// Takes up to `amount` from the account's online chips (never below 0) in one
// database step. Returns {status, debited, balance}: debited is what was
// surely taken (0 for guests, on errors and when unknown), so a winner is only
// paid money that is confirmed.
async function debitChips(userId, amount, fetchFn = fetch, op) {
  if (!SERVICE_KEY || !userId || !Number.isInteger(amount) || amount <= 0) return { status: "skipped", debited: 0, balance: null };
  const res = await callRpc("debit_online_chips", { p_user: userId, p_amount: amount }, fetchFn, "debitChips", op);
  if (res.status !== "ok") return { status: res.status, debited: 0, balance: null };
  const out = res.data;
  if (!Number.isInteger(out?.debited)) return { status: "unknown", debited: 0, balance: null };
  const debited = Math.max(0, Math.min(out.debited, amount));
  const balance = Number.isInteger(out?.balance) ? out.balance : null;
  return { status: "ok", debited, balance };
}

// B7: stats of a finished online round (wins/losses/rounds/earned/lost) are
// written by the server only. amount = cents that really moved for this player.
// Returns "ok" | "failed" | "unknown" | "skipped".
async function recordOnlineRound(userId, won, amount, fetchFn = fetch, op) {
  if (!SERVICE_KEY || !userId) return "skipped";
  const body = { p_user: userId, p_won: !!won, p_amount: Math.max(0, Math.round(amount) || 0) };
  return (await callRpc("record_online_round", body, fetchFn, "recordOnlineRound", op)).status;
}

// Pays one finished round in ONE database transaction (CHIPS_ATOMIC=1, after the
// migration 20261230120000_settle_online_round.sql): all of it or nothing, once
// per round. players = [{seat, user_id|null, outcome, amount}], history = the body
// of macung_record_game or null. Returns {status, players: [{seat, delta, balance}]};
// "missing" = the database doesn't have the function yet (nothing was saved).
async function settleRoundOnce(roundId, players, history, fetchFn = fetch) {
  if (!SERVICE_KEY) return { status: "skipped", players: null };
  const h = history && HISTORY ? { played_at: history.p_played_at, duration_s: history.p_duration_s, table_id: history.p_table_id,
    player_count: history.p_player_count, win_type: history.p_win_type, details: history.p_details } : null;
  const out = await callRpc("settle_online_round", { p_round: roundId, p_players: players, p_history: h }, fetchFn, "settleRound", roundId, true);
  if (out.status !== "ok") return { status: out.status === "failed" && out.code === 404 ? "missing" : out.status, players: null };
  const list = out.data?.players;
  const good = Array.isArray(list) && list.length === players.length && list.every((x, i) => x?.seat === players[i].seat && Number.isInteger(x.delta));
  return good ? { status: "ok", players: list } : { status: "unknown", players: null };
}

// Pika 53: saves one finished round in the players' history (only with
// GAME_HISTORY=1, after the migration 20261220120000_game_history.sql is
// applied). The database keeps each (game, account) once, so a repeat is
// harmless and every unclear answer may be tried again.
const HISTORY = process.env.GAME_HISTORY === "1";
async function recordGameHistory(body, fetchFn = fetch) {
  if (!HISTORY || !SERVICE_KEY || !body) return "skipped";
  for (let attempt = 0; ; attempt++) {
    let status;
    try {
      const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/macung_record_game`, {
        method: "POST",
        headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) return "ok";
      status = res.status;
      // refused (4xx, except "too many") → trying again changes nothing
      if (status !== 429 && status !== 408 && status < 500) {
        report("ERROR", "history.save", "game history refused", { status, game: body.p_game_id });
        return "failed";
      }
    } catch (e) { status = e?.cause?.code || e?.code || e?.name || "network"; }
    if (attempt >= RETRY_DELAYS.length) {
      report("ERROR", "history.save", "game history not confirmed", { status, game: body.p_game_id });
      return "unknown";
    }
    await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
  }
}

module.exports = { verifyUser, verifyAccount, applyChips, debitChips, recordOnlineRound, recordGameHistory, settleRoundOnce, ATOMIC, HISTORY };

// Use the caller's JWT for the scoped friends RPC, never the server key as
// the bearer. No profile response or credential is logged.
module.exports.friendIds = async function friendIds(token, offset, fetchFn = fetch) {
  if (!token || !SERVICE_KEY) return null;
  const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/macung_list_friends`, {
    method:"POST", headers:{apikey:SERVICE_KEY, Authorization:`Bearer ${token}`, "Content-Type":"application/json"},
    body:JSON.stringify({p_offset:offset}), signal:AbortSignal.timeout(5000)
  });
  if (!res.ok) return null;
  const rows = await res.json();
  if (!Array.isArray(rows) || !rows.every(row=>typeof row?.id==="string" && UUID.test(row.id))) return null;
  return rows.slice(0,20).map(row=>row.id);
};

// Pika 48: the account's current online balance (euro cents), read with the
// server key before a rematch. Returns {status:"ok"|"unavailable"|"skipped", balance}.
module.exports.readBalance = async function readBalance(userId, fetchFn = fetch) {
  if (!SERVICE_KEY || typeof userId !== "string" || !UUID.test(userId)) return { status: "skipped", balance: null };
  let res;
  try {
    res = await fetchFn(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${userId}&select=balance`, {
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` },
      signal: AbortSignal.timeout(5000),
    });
  } catch { return { status: "unavailable", balance: null }; }
  if (!res.ok) return { status: "unavailable", balance: null };
  let rows;
  try { rows = await res.json(); } catch { return { status: "unavailable", balance: null }; }
  const balance = Array.isArray(rows) ? rows[0]?.balance : null;
  // no profile row = no chips
  if (Array.isArray(rows) && rows.length === 0) return { status: "ok", balance: 0 };
  return Number.isInteger(balance) ? { status: "ok", balance } : { status: "unavailable", balance: null };
};
