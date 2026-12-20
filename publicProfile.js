// Pika 59: public profile of another player.
// At a table / waiting room the client sends only a room code and a seat; the
// server resolves the seat to an account and asks the database for the public
// view (macung_server_public_profile). Account ids never go back to the client,
// and only whitelisted public fields are sent: name, icon, online totals,
// the friendship state and, only between friends, the presence status.
const SUPABASE_URL = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RELATIONS = new Set(["none","sent","incoming","friends","blocked"]);
const FRIEND_ANSWERS = new Set(["sent","incoming","friends","limit"]);

async function rpc(name, body, fetchFn, token = SERVICE_KEY) {
  if (!SERVICE_KEY || !token) return null;
  const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method:"POST",
    headers:{apikey:SERVICE_KEY, Authorization:`Bearer ${token}`, "Content-Type":"application/json"},
    body:JSON.stringify(body), signal:AbortSignal.timeout(5000)
  });
  return res.ok ? res.json() : null;
}

const count = v => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);

// Database row → the public answer (anything else in the row is dropped)
function publicView(row, status) {
  if (!row || typeof row.name !== "string" || !RELATIONS.has(row.relation)) return null;
  const blocked = row.relation === "blocked";
  const out = {
    name:[...row.name.trim() || "Lojtar"].slice(0, 24).join(""),
    icon:typeof row.icon === "string" && row.icon.length <= 32 ? row.icon : null,
    relation:row.relation,
    stats:blocked ? null : {wins:count(row.wins), losses:count(row.losses), macung:count(row.macung),
      kent:count(row.kent), surrenders:count(row.surrenders)},
  };
  // Existing privacy rule (friendPresence): the status is shown to friends only
  if (row.relation === "friends" && ["online","offline","playing"].includes(status)) out.status = status;
  return out;
}

function statusOf(userId, presence, rooms) {
  let online = false;
  for (const entry of presence?.sockets?.values?.() || []) if (entry.userId === userId) online = true;
  for (const room of Object.values(rooms)) for (const p of room.players) {
    if (p.userId !== userId || p.disconnected) continue;
    if (room.started && !room.roundEnded && !room.surrendered.has(p.seat)) return "playing";
    online = true;
  }
  return online ? "online" : "offline";
}

// Seat in a room → {me, target} accounts, or null
function seatPair(socket, rooms, code, seat) {
  const r = typeof code === "string" ? rooms[code] : null;
  if (!r || !Number.isInteger(seat) || seat < 0 || seat > 3) return null;
  const me = [...r.players, ...r.pending].find(p => p.id === socket.id && !p.disconnected);
  const target = r.players.find(p => p.seat === seat) || r.pending.find(p => p.seat === seat);
  if (!me?.userId || !target?.userId || target.userId === me.userId) return null;
  return {me, target};
}

// Main namespace: tableProfile {code, seat} and tableFriend {code, seat}.
// They only read / write the database: the game, its timers and the seats
// are not touched, so opening a profile never pauses or changes the round.
function attachTableProfile(on, socket, rooms, getPresence, fetchFn = fetch) {
  let busy = false, next = 0;
  async function guarded(reply, wait, work) {
    if (typeof reply !== "function") return;
    if (busy || Date.now() < next) return reply(null);
    busy = true;
    next = Date.now() + wait;
    let answer = null;
    try { answer = await work(); } catch { /* unavailable: the client offers to try again */ }
    finally { busy = false; }
    if (socket.connected) reply(answer);
  }
  on("tableProfile", (data, reply) => guarded(reply, 400, async () => {
    const pair = seatPair(socket, rooms, data?.code, data?.seat);
    if (!pair) return null;
    const rows = await rpc("macung_server_public_profile", {p_actor:pair.me.userId, p_player:pair.target.userId}, fetchFn);
    const row = Array.isArray(rows) ? rows[0] : null;
    return publicView(row, row?.relation === "friends" ? statusOf(pair.target.userId, getPresence(), rooms) : null);
  }));
  on("tableFriend", (data, reply) => guarded(reply, 1500, async () => {
    const pair = seatPair(socket, rooms, data?.code, data?.seat);
    if (!pair) return null;
    const out = await rpc("macung_server_friend", {p_actor:pair.me.userId, p_player:pair.target.userId}, fetchFn);
    return FRIEND_ANSWERS.has(out) ? out : null;
  }));
}

// Relation to another account, checked with the caller's own token (the
// database uses auth.uid(), never an id chosen by the caller). null = unknown.
async function relationOf(token, id, fetchFn = fetch) {
  if (typeof id !== "string" || !UUID.test(id)) return null;
  const rows = await rpc("macung_public_profile", {p_player:id}, fetchFn, token);
  const r = Array.isArray(rows) ? rows[0]?.relation : null;
  return RELATIONS.has(r) ? r : null;
}

// /presence namespace: profileStatus {id} → "online" | "offline" | "playing"
// for a friend, null otherwise (same rule as the friends list).
function attachProfileStatus(socket, token, rooms, presence, fetchFn = fetch) {
  let busy = false, next = 0;
  socket.on("profileStatus", async (data, reply) => {
    if (typeof reply !== "function") return;
    const id = data?.id;
    if (busy || Date.now() < next || typeof id !== "string" || !UUID.test(id)) return reply(null);
    busy = true;
    next = Date.now() + 500;
    let answer = null;
    try {
      if (await relationOf(token, id, fetchFn) === "friends") answer = statusOf(id, presence, rooms);
    } catch { /* unknown is not offline */ }
    finally { busy = false; }
    if (socket.connected) reply(answer);
  });
}

module.exports = {attachTableProfile, attachProfileStatus, relationOf, publicView, statusOf};
