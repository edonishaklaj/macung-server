// Private reply to the requesting socket only. The access token determines
// the friends list via auth.uid(), never a set of ids chosen by the caller.
function statuses(ids, presence, rooms) {
  const online = new Set(), playing = new Set();
  for (const entry of presence.sockets.values()) if (entry.userId) online.add(entry.userId);
  for (const room of Object.values(rooms)) {
    for (const player of room.players) {
      if (!player.userId || player.disconnected) continue;
      online.add(player.userId);
      if (room.started && !room.roundEnded && !room.surrendered.has(player.seat))
        playing.add(player.userId);
    }
  }
  return ids.map(id => ({id, status:playing.has(id) ? "playing" : online.has(id) ? "online" : "offline"}));
}

function attachFriends(socket, presence, rooms, fetchPage) {
  let busy = false, next = 0;
  socket.on("friendStatus", async (offset, reply) => {
    if (typeof reply !== "function") return;
    if (busy || Date.now() < next || !Number.isSafeInteger(offset) || offset < 0 || offset % 20)
      return reply(null);
    busy = true;
    next = Date.now() + 2000;
    let result = null;
    try {
      const ids = await fetchPage(offset);
      if (ids) result = statuses(ids, presence, rooms);
    } catch { /* Unavailable is distinct from offline. */ }
    finally { busy = false; }
    if (socket.connected) reply(result);
  });
}

module.exports = { statuses, attachFriends };
