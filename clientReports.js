// Pika 09: POST /client-errors — error reports sent by the game in the browser
// (src/monitor.js in the frontend). They go to the same server log as the
// server's own reports, marked src:"client". Nothing is stored or served back:
// players can only send, never read.
// Limits: allowed origins only, 16 KB per request, 10 reports per request,
// 30 requests per address per 10 minutes. The address itself is never logged.
const LEVELS = new Set(["CRITICAL", "ERROR", "WARNING"]);
const CTX = ["v", "mode", "device", "browser", "os", "session", "phase", "players", "page", "stack", "where", "seat", "round", "expected", "got", "status", "reason", "kind", "name", "ms"];

class ClientReports {
  constructor({ report, isAllowedOrigin, max = 30, windowMs = 10 * 60 * 1000, now = Date.now }) {
    this.report = report; this.isAllowedOrigin = isAllowedOrigin;
    this.max = max; this.windowMs = windowMs; this.now = now;
    this.hits = new Map();
  }
  limited(addr) {
    const t = this.now();
    let h = this.hits.get(addr);
    if (!h || t - h.start > this.windowMs) {
      if (this.hits.size > 5000) this.hits.clear();
      h = { start: t, n: 0 };
      this.hits.set(addr, h);
    }
    return ++h.n > this.max;
  }
  handle(req, res) {
    try {
      // only the game itself (browsers always send Origin on these requests)
      if (!req.headers.origin || !this.isAllowedOrigin(req.headers.origin)) return res.status(403).end();
      const addr = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
      if (this.limited(addr)) return res.status(429).end();
      let body = req.body;
      if (typeof body === "string") { try { body = JSON.parse(body); } catch { return res.status(400).end(); } }
      const list = Array.isArray(body?.reports) ? body.reports.slice(0, 10) : [];
      for (const x of list) {
        if (!x || typeof x !== "object") continue;
        const level = LEVELS.has(x.level) ? x.level : "ERROR";
        const cat = "client." + String(x.cat || "other").replace(/[^\w.-]/g, "").slice(0, 30);
        const ctx = { src: "client" };
        for (const k of CTX) if (x.ctx && x.ctx[k] !== undefined && typeof x.ctx[k] !== "object") ctx[k] = x.ctx[k];
        const count = Number.isInteger(x.count) && x.count > 0 ? Math.min(x.count, 100000) : 1;
        if (count > 1) ctx.got = count;   // repeats counted in the browser
        this.report(level, cat, typeof x.msg === "string" ? x.msg : "", ctx);
      }
      res.status(204).end();
    } catch {
      res.status(400).end();
    }
  }
}

module.exports = { ClientReports };
