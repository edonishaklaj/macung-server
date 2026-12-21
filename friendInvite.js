// Private, transient invitations only. Joining still goes through joinRoom.
// Pika 92: the server picks ONE channel per invitation: the friend has the
// game open → in-app (gameInvite); otherwise → push (push.invite). Never both.
// A friend in an active game gets neither (the game is not interrupted).
// reply(true) only when the channel really delivered (socket emit, or
// OneSignal accepted the push); otherwise reply(false), no false success.
const { statuses } = require("./friendPresence");
function attachInvites(socket, userId, rooms, presence, namespace, fetchPage, push = null) {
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
          const busyNow = statuses([id], presence, rooms)[0]?.status === "playing";
          if (!busyNow) for (const [sid, record] of presence.sockets) {
            if (record.userId !== id) continue;
            const recipient = namespace.sockets.get(sid);
            if (!recipient?.connected) continue;
            recipient.emit("gameInvite", {code, name:sender.name, tableId:room.tableId});
            sent = true;
          }
          if (!sent && !busyNow && push) {
            sent = await push.invite(userId, id, sender.name, code).catch(() => false);
          }
          if (sent) recent.set(id, now + 60000);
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
