// B8: room codes and a limit on wrong codes.
const crypto = require("crypto");

// 6 characters without look-alikes (no 0/O, 1/I/L): 31^6 ≈ 887 million codes
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 6;

function makeCode(taken = {}) {
  for (;;) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (!taken[code]) return code;
  }
}

// What the player typed → the form codes are stored in ("abc 123" → "ABC123")
function normalizeCode(code) {
  return typeof code === "string" ? code.replace(/\s+/g, "").toUpperCase().slice(0, 12) : "";
}

// Counts wrong codes per address. After `max` wrong codes within `windowMs`
// that address must wait until the oldest one is older than windowMs.
class JoinLimiter {
  constructor({ max = 10, windowMs = 10 * 60 * 1000, now = Date.now } = {}) {
    this.max = max; this.windowMs = windowMs; this.now = now;
    this.fails = new Map();
  }
  recent(key) {
    const since = this.now() - this.windowMs;
    const list = (this.fails.get(key) || []).filter(t => t > since);
    if (list.length) this.fails.set(key, list); else this.fails.delete(key);
    return list;
  }
  blocked(key) { return this.recent(key).length >= this.max; }
  fail(key) { const list = this.recent(key); list.push(this.now()); this.fails.set(key, list); }
  // Old entries are dropped so the map doesn't grow forever
  sweep() { for (const key of [...this.fails.keys()]) this.recent(key); }
}

// The player's address: Render's proxy puts it first in x-forwarded-for
function clientAddress(socket) {
  const fwd = socket.handshake?.headers?.["x-forwarded-for"];
  const first = typeof fwd === "string" ? fwd.split(",")[0].trim() : "";
  return first || socket.handshake?.address || "?";
}

module.exports = { makeCode, normalizeCode, JoinLimiter, clientAddress, ALPHABET, CODE_LENGTH };
