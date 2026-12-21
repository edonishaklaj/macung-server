// Pika 49: block and report a player from the table. The client sends only a
// seat and a fixed action; the server resolves the seat to an account and
// adds the room and game ids. Account ids never go back to the client.
const SUPABASE_URL = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co";
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REPORT_REASONS = ["cheating","collusion","behavior","name_avatar","abuse","other"];
const TABLE_ACTIONS = new Set(["block", ...REPORT_REASONS]);
const ANSWERS = new Set(["block","reported","limit"]);

async function rpc(name, body, fetchFn) {
  if (!SERVICE_KEY) return null;
  const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method:"POST",
    headers:{apikey:SERVICE_KEY, Authorization:`Bearer ${SERVICE_KEY}`, "Content-Type":"application/json"},
    body:JSON.stringify(body), signal:AbortSignal.timeout(5000)
  });
  return res.ok ? res.json() : null;
}

// Accounts that blocked userId or that userId blocked. null = unknown.
async function blockPeers(userId, fetchFn = fetch) {
  if (!userId) return new Set();
  try {
    const rows = await rpc("macung_block_peers", {p_user:userId}, fetchFn);
    if (!Array.isArray(rows)) return null;
    return new Set(rows.map(row => row?.id).filter(id => typeof id === "string" && UUID.test(id)));
  } catch { return null; }
}

function attachPlayerSafety(on, socket, rooms, fetchFn = fetch) {
  let busy = false, next = 0;
  on("playerSafety", async (data, reply) => {
    if (typeof reply !== "function") return;
    const {code, seat, action} = data || {};
    const r = typeof code === "string" ? rooms[code] : null;
    if (busy || Date.now() < next || !r || !TABLE_ACTIONS.has(action) ||
        !Number.isInteger(seat) || seat < 0 || seat > 3) return reply(false);
    const me = [...r.players, ...r.pending].find(p => p.id === socket.id && !p.disconnected);
    const target = r.players.find(p => p.seat === seat);
    if (!me?.userId || !target?.userId || target.userId === me.userId) return reply(false);
    busy = true;
    next = Date.now() + 3000;
    let answer = false;
    try {
      const out = await rpc("macung_server_safety", {
        p_actor:me.userId, p_player:target.userId, p_action:action, p_room:code,
        p_game:r.started ? r.uid : null, p_round:r.started ? r.roundNum : null
      }, fetchFn);
      if (ANSWERS.has(out)) answer = out;
    } catch { /* unavailable: the client offers to try again */ }
    finally { busy = false; }
    if (socket.connected) reply(answer);
  });
}

// Pika 59: public profile of a seat at the table (waiting room and game).
// The client sends a room code and a seat, never an id; the reply holds only
// public data (name, avatar, online stats, friendship, table status) and no
// account id. A blocked pair gets {unavailable:true}, the same as a failure,
// so the block is never revealed. Nothing here touches the game or its timer.
const FRIENDSHIP = new Set(["none","sent","incoming","friends"]);
const FRIEND_ANSWERS = new Set(["sent","incoming","friends","limit"]);
const count = v => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function seatPair(r, socket, seat) {
  const me = [...r.players, ...r.pending].find(p => p.id === socket.id && !p.disconnected);
  const target = r.players.find(p => p.seat === seat);
  if (!me || !target || target.id === socket.id || (me.userId && target.userId === me.userId)) return null;
  return {me, target};
}

function tableStatus(r, target) {
  if (target.disconnected) return "offline";
  return r.started && !r.roundEnded && !r.surrendered?.has(target.seat) ? "playing" : "online";
}

function publicReply(row, r, target) {
  return {
    name: String(target.name || row.name || "Lojtar").slice(0, 40),
    icon: typeof row.icon === "string" ? row.icon.slice(0, 16) : null,
    wins: count(row.wins), losses: count(row.losses), macungWins: count(row.macung_wins),
    kentWins: count(row.kent_wins), surrenders: count(row.surrenders),
    friendship: FRIENDSHIP.has(row.friendship) ? row.friendship : "none",
    status: tableStatus(r, target),
  };
}

function attachPublicProfile(on, socket, rooms, fetchFn = fetch) {
  let busy = false, next = 0;
  const valid = (data) => {
    const {code, seat} = data || {};
    const r = typeof code === "string" ? rooms[code] : null;
    if (!r || !Number.isInteger(seat) || seat < 0 || seat > 3) return null;
    const pair = seatPair(r, socket, seat);
    return pair && {r, ...pair};
  };
  on("publicProfile", async (data, reply) => {
    if (typeof reply !== "function") return;
    const v = busy || Date.now() < next ? null : valid(data);
    if (!v) return reply(false);
    const {r, me, target} = v;
    if (!target.userId) return reply({guest: true, name: String(target.name || "Lojtar").slice(0, 40), status: tableStatus(r, target)});
    busy = true;
    next = Date.now() + 700;
    let answer = false;
    try {
      const rows = await rpc("macung_server_public_profile", {p_viewer: me.userId || null, p_player: target.userId}, fetchFn);
      if (Array.isArray(rows)) answer = rows[0] ? publicReply(rows[0], r, target) : {unavailable: true};
    } catch { /* unavailable: the client offers to try again */ }
    finally { busy = false; }
    if (socket.connected) reply(answer);
  });
  on("tableFriend", async (data, reply) => {
    if (typeof reply !== "function") return;
    const v = busy || Date.now() < next ? null : valid(data);
    if (!v || !v.me.userId || !v.target.userId) return reply(false);
    busy = true;
    next = Date.now() + 1500;
    let answer = false;
    try {
      const out = await rpc("macung_server_friend", {p_actor: v.me.userId, p_player: v.target.userId}, fetchFn);
      if (FRIEND_ANSWERS.has(out)) answer = out;
    } catch { /* unavailable */ }
    finally { busy = false; }
    if (socket.connected) reply(answer);
  });
}

module.exports = {attachPlayerSafety, attachPublicProfile, blockPeers, REPORT_REASONS, rpc};
