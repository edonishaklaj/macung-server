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

// Pika 06: one call to a database function. A call is tried again (a few
// times, a little later) only when it surely changed nothing: the database
// answered 429/500/503 (the function's transaction was rolled back), or the
// server could not be reached at all. A timeout or a cut connection is never
// retried — the change may already be saved, and doing it twice would pay twice.
const RETRY_STATUS = new Set([429, 500, 503]);
const RETRY_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
const RETRY_DELAYS = String(process.env.CHIPS_RETRY_MS || "300,1000,3000").split(",").map(Number);
async function callRpc(name, body, fetchFn, label) {
  let lastStatus;
  for (let attempt = 0; ; attempt++) {
    let retry = false;
    try {
      const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
        method: "POST",
        headers: {
          apikey: SERVICE_KEY,
          Authorization: `Bearer ${SERVICE_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        // a function that returns nothing (record_online_round) may answer 204 with no body
        if (res.status === 204) return { ok: true, data: null };
        return { ok: true, data: await res.json() };
      }
      lastStatus = res.status;
      console.log(`${label}:`, res.status, await res.text());
      retry = RETRY_STATUS.has(res.status);
    } catch (e) {
      lastStatus = e?.cause?.code || e?.code || "network";
      console.log(`${label}:`, e.message);
      retry = RETRY_CODES.has(e?.cause?.code || e?.code);
    }
    if (!retry || attempt >= RETRY_DELAYS.length) {
      // Pika 09: chips/stats change not saved, even after trying again
      report("ERROR", "db.rpc", `database call failed: ${name}`, { rpc: name, attempts: attempt + 1, status: lastStatus });
      return { ok: false };
    }
    report("WARNING", "db.retry", `database call retried: ${name}`, { rpc: name, status: lastStatus });
    await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt]));
  }
}

// Adds delta (may be negative) to the account's online chips. Returns the new
// balance, or null if nothing was saved.
async function applyChips(userId, delta, fetchFn = fetch) {
  if (!SERVICE_KEY || !userId || !Number.isInteger(delta) || delta === 0) return null;
  const out = await callRpc("apply_online_chips", { p_user: userId, p_delta: delta }, fetchFn, "applyChips");
  return out.ok && Number.isInteger(out.data) ? out.data : null;
}

// Takes up to `amount` from the account's online chips (never below 0) in one
// database step. Returns {debited, balance}: debited is what was really taken
// (0 for guests and on errors), so a winner is only paid money that exists.
async function debitChips(userId, amount, fetchFn = fetch) {
  const none = { debited: 0, balance: null };
  if (!SERVICE_KEY || !userId || !Number.isInteger(amount) || amount <= 0) return none;
  const res = await callRpc("debit_online_chips", { p_user: userId, p_amount: amount }, fetchFn, "debitChips");
  if (!res.ok) return none;
  const out = res.data;
  const debited = Number.isInteger(out?.debited) ? Math.max(0, Math.min(out.debited, amount)) : 0;
  const balance = Number.isInteger(out?.balance) ? out.balance : null;
  return { debited, balance };
}

// B7: stats of a finished online round (wins/losses/rounds/earned/lost) are
// written by the server only. amount = cents that really moved for this player.
async function recordOnlineRound(userId, won, amount, fetchFn = fetch) {
  if (!SERVICE_KEY || !userId) return false;
  const body = { p_user: userId, p_won: !!won, p_amount: Math.max(0, Math.round(amount) || 0) };
  return (await callRpc("record_online_round", body, fetchFn, "recordOnlineRound")).ok;
}

module.exports = { verifyUser, applyChips, debitChips, recordOnlineRound };
