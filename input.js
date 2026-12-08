// B4: everything a browser sends is checked and trimmed before the game uses it.
const VALID_TABLES = new Set([1, 2, 3, 4, 5]);
const MAX_NAME = 24;

function cleanName(v) {
  if (typeof v !== "string") return "Lojtar";
  // no control characters, one space between words, at most MAX_NAME characters
  const s = v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ").trim();
  return [...s].slice(0, MAX_NAME).join("") || "Lojtar";
}
const cleanString = (v, max) => (typeof v === "string" && v.length <= max ? v : null);

// Returns a cleaned copy of the event data. Unknown fields are kept as they
// are; the fields the game reads are made safe.
function cleanInput(data) {
  const d = { ...data };
  if ("playerName" in d) d.playerName = cleanName(d.playerName);
  if ("tableId" in d) {
    const t = Number(d.tableId);
    d.tableId = VALID_TABLES.has(t) ? t : null;
  }
  if ("email" in d) d.email = cleanString(d.email, 254);
  if ("accessToken" in d) d.accessToken = cleanString(d.accessToken, 4096);
  if ("code" in d) d.code = cleanString(d.code, 12) || "";
  if ("token" in d) d.token = cleanString(d.token, 64);
  if ("cardId" in d) d.cardId = cleanString(d.cardId, 64);
  if ("cardIdx" in d) d.cardIdx = Number.isInteger(d.cardIdx) && d.cardIdx >= 0 && d.cardIdx < 20 ? d.cardIdx : -1;
  if ("type" in d) d.type = cleanString(d.type, 16);
  if ("localHand" in d) d.localHand = Array.isArray(d.localHand) ? d.localHand.slice(0, 20) : [];
  return d;
}

// At most `rate` events per second per connection, with short bursts up to
// `burst`. take() is false when an event must be dropped.
class EventLimiter {
  constructor({ rate = 20, burst = 40, now = Date.now } = {}) {
    this.rate = rate; this.burst = burst; this.now = now;
    this.tokens = burst; this.last = now(); this.dropped = 0;
  }
  take() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.last) / 1000) * this.rate);
    this.last = t;
    if (this.tokens >= 1) { this.tokens -= 1; return true; }
    this.dropped++;
    return false;
  }
}

module.exports = { cleanInput, cleanName, EventLimiter, VALID_TABLES, MAX_NAME };
