// Private, transient invitations only. Joining still goes through joinRoom.
// Pika 59: from a public profile the friends-list page is unknown, so
// offset may be left out; then isFriend(id) asks the database instead.
function attachInvites(socket, userId, rooms, presence, namespace, fetchPage, isFriend = async () => false) {
  let busy = false, next = 0;
  socket.on("inviteFriend", async (data, reply) => {
    if (typeof reply !== "function") return;
    const {code, id, offset} = data || {};
    if (busy || Date.now() < next || typeof code !== "string" ||
        !/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(code) ||
        typeof id !== "string" || id.length > 36 || id === userId ||
        (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || offset % 20))) return reply(false);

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
      const friend = offset === undefined ? await isFriend(id) : (await fetchPage(offset))?.includes(id);
      const sender = host();
      if (socket.connected && sender && friend === true) {
        const now = Date.now();
        const recent = room.invites ||= new Map();
        for (const [target, until] of recent) if (until <= now) recent.delete(target);
        if (!recent.has(id) && recent.size < 10) {
          for (const [sid, record] of presence.sockets) {
            if (record.userId !== id) continue;
            const recipient = namespace.sockets.get(sid);
            if (!recipient?.connected) continue;
            recipient.emit("gameInvite", {code, name:sender.name, tableId:room.tableId});
            sent = true;
          }
          if (sent) recent.set(id, now + 60000);
        }
      }
    } catch { /* no delivery if the friendship can't be verified */ }
    finally { busy = false; }
    if (socket.connected) reply(sent);
  });
}
module.exports = {attachInvites};
