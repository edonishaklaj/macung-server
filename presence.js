// Pika 14: how many real players have the game open right now.
// Each open game page keeps one small connection on the "/presence"
// namespace. A player is counted once, however many tabs or devices:
//  - with an account: by the account id the server checked (userId)
//  - a guest: by the random id that browser keeps (shared by its tabs);
//    a guest id that also belongs to a signed-in tab is not counted again.
// AI opponents run in the browser and never connect, so they are never counted.
// Only the number leaves the server: no names, ids or addresses.
const GUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class Presence {
  constructor({ onChange = () => {}, throttleMs = 2000, maxPerAddress = 30 } = {}) {
    this.sockets = new Map();   // socket id → { userId, guestId, address, at }
    this.perAddress = new Map(); // address → open presence connections
    this.onChange = onChange;
    this.throttleMs = throttleMs;
    this.maxPerAddress = maxPerAddress;
    this.sent = null;           // last number sent to everyone
    this.timer = null;
  }

  // false = too many connections from one address (refused, not counted)
  add(id, { userId = null, guestId = null, address = "?" } = {}) {
    if (this.sockets.has(id)) this.remove(id);
    const n = this.perAddress.get(address) || 0;
    if (n >= this.maxPerAddress) return false;
    this.perAddress.set(address, n + 1);
    const guest = typeof guestId === "string" && GUEST_ID.test(guestId) ? guestId.toLowerCase() : null;
    this.sockets.set(id, { userId: userId || null, guestId: guest, address, at: Date.now() });
    this.changed();
    return true;
  }

  remove(id) {
    const s = this.sockets.get(id);
    if (!s) return;
    this.sockets.delete(id);
    const n = (this.perAddress.get(s.address) || 1) - 1;
    if (n > 0) this.perAddress.set(s.address, n); else this.perAddress.delete(s.address);
    this.changed();
  }

  count() {
    const users = new Set(), linked = new Set(), guests = new Set();
    for (const [id, s] of this.sockets) {
      if (s.userId) { users.add(s.userId); if (s.guestId) linked.add(s.guestId); }
      else guests.add(s.guestId || "socket:" + id); // no valid id: this one connection
    }
    let n = users.size;
    for (const g of guests) if (!linked.has(g)) n++;
    return n;
  }

  // What everyone receives. Pika 15 adds the active tables here.
  snapshot() { return { players: this.count() }; }

  // Many joins/leaves at once (a server restart, a page refresh) become one
  // message at most every throttleMs, and only when the number changed.
  changed() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const snap = this.snapshot();
      if (snap.players === this.sent) return;
      this.sent = snap.players;
      this.onChange(snap);
    }, this.throttleMs);
    if (this.timer.unref) this.timer.unref();
  }
}

// Accounts online now, the one definition for every administrator view: the
// game page is open, or a seat at a table is still connected (a page in the
// background closes only its presence connection). Each account once.
function onlineAccounts(presence, rooms) {
  const ids = new Set();
  for (const s of presence.sockets.values()) if (s.userId) ids.add(s.userId);
  for (const r of Object.values(rooms))
    for (const p of [...r.players, ...r.pending]) if (p.userId && !p.disconnected) ids.add(p.userId);
  return ids;
}

module.exports = { Presence, GUEST_ID, onlineAccounts };
