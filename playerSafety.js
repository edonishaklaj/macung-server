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

module.exports = {attachPlayerSafety, blockPeers, REPORT_REASONS};
