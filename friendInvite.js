// Private, transient invitations only. Joining still goes through joinRoom.
// Pika 92: the friend has the game open → in-app (gameInvite); otherwise → push
// (push.invite). A friend in an active game gets neither (no interruption).
// "Open" is not trusted: the connection of a phone that was just locked looks
// alive for up to ~45 s. The page confirms (ack true) once the invitation is
// really on a visible screen; no device confirms within ackMs → push. A later
// confirmation changes nothing: nothing is sent twice.
// reply(true) only when a page confirmed or OneSignal accepted the push;
// otherwise reply(false), no false success.
const { statuses } = require("./friendPresence");
const ACK_MS = Number(process.env.INVITE_ACK_MS) || 3000;

// To every open page of the account → true at the first confirmation, false
// when none came in time (or there is no page).
function offer(recipients, data, ackMs) {
  return new Promise(resolve => {
    let open = recipients.length;
    if (!open) return resolve(false);
    for (const r of recipients) r.timeout(ackMs).emit("gameInvite", data, (error, shown) => {
      if (!error && shown === true) resolve(true);
      else if (--open === 0) resolve(false);
    });
  });
}

function attachInvites(socket, userId, rooms, presence, namespace, fetchPage, push = null, ackMs = ACK_MS) {
  let busy = false, next = 0;
  socket.on("inviteFriend", async (data, reply) => {
    if (typeof reply !== "function") return;
    const {code, id, offset} = data || {};
    if (busy || Date.now() < next || typeof code !== "string" ||
        !/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(code) ||
        typeof id !== "string" || id.length > 36 || id === userId ||
        !Number.isSafeInteger(offset) || offset < 0 || offset % 20) return reply(false);

    const room = rooms[code];
    const host = () => room && rooms[code] === room && !room.started &&
      room.players.length + room.pending.length < 4 &&
      ![...room.players,...room.pending].some(p => p.userId === id) &&
      room.players.find(p => p.seat === room.host && !p.disconnected && p.userId === userId);
    if (!host()) return reply(false);
    busy = true;
    next = Date.now() + 1500;
    let sent = false;
    try {
      const ids = await fetchPage(offset);
      const sender = host();
      if (socket.connected && sender && ids?.includes(id)) {
        const now = Date.now();
        const recent = room.invites ||= new Map();
        for (const [target, until] of recent) if (until <= now) recent.delete(target);
        if (!recent.has(id) && recent.size < 10) {
          const playing = () => statuses([id], presence, rooms)[0]?.status === "playing";
          if (!playing()) {
            recent.set(id, now + 60000); // taken while waiting: no second one meanwhile
            try {
              const pages = [];
              for (const [sid, record] of presence.sockets) {
                const page = record.userId === id && namespace.sockets.get(sid);
                if (page && page.connected) pages.push(page);
              }
              sent = await offer(pages, {code, name:sender.name, tableId:room.tableId}, ackMs);
              // The wait may have changed things: the room started or is full, the
              // friend joined it or plays elsewhere → no push for it any more
              if (!sent && push && host() && !playing())
                sent = await push.invite(userId, id, sender.name, code).catch(() => false);
            } finally { if (!sent) recent.delete(id); }
          }
        }
      }
    } catch { /* no delivery if the friendship can't be verified */ }
    finally { busy = false; }
    if (socket.connected) reply(sent);
  });
}

// Pika 92: the page reports a friend request it sent or accepted. The server
// checks in the database that it really happened (and the recipient's
// preferences) before any push; the page picks neither the text nor a list.
function attachFriendPush(socket, userId, push) {
  let next = 0;
  socket.on("friendPush", async (data, reply) => {
    const done = v => { if (typeof reply === "function" && socket.connected) reply(v); };
    const {id, kind} = data || {};
    if (Date.now() < next || typeof id !== "string" || id.length > 36 || id === userId ||
        (kind !== "request" && kind !== "accept")) return done(false);
    next = Date.now() + 1500;
    let ok = false;
    try { ok = await push.friendEvent(userId, id, kind); } catch { /* push is optional */ }
    done(ok);
  });
}
module.exports = {attachInvites, attachFriendPush};
