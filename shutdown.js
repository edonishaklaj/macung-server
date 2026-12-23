// Safe shutdown: on SIGTERM (deploy, restart, sleep) the server starts nothing
// new and exits only when every save already started is finished: charges,
// surrender fees, winner's payment, stats and history. Render kills the
// process 30 s after SIGTERM, so it waits at most SHUTDOWN_MS (25 s) and
// reports what was still open. It never pays, charges or refunds by itself,
// and it can't help when the process is killed at once (SIGKILL, power, OOM).
function createShutdown({ report, onStart = () => {}, onEnd = () => {}, exit = (code) => process.exit(code), maxMs = Number(process.env.SHUTDOWN_MS) || 25000 }) {
  const open = new Set();
  const self = {
    active: false,
    // Remembers a started save until it ends; returns the same promise.
    // info: {kind, …} – fields for the report (never names, emails or codes)
    track(promise, info) {
      const entry = { info };
      open.add(entry);
      const end = () => open.delete(entry);
      promise.then(end, end);
      entry.promise = promise;
      return promise;
    },
    async begin(signal) {
      if (self.active) return;
      self.active = true;
      const t0 = Date.now();
      console.log(`Shutdown (${signal}): saves still open: ${open.size}`);
      try { onStart(); } catch (e) { report("ERROR", "shutdown.start", e, {}); }
      let timer;
      const late = new Promise((r) => { timer = setTimeout(r, maxMs, "late"); });
      // one save may start the next (charge → payment → stats, history)
      while (open.size > 0) {
        const all = Promise.allSettled([...open].map((x) => x.promise));
        if ((await Promise.race([all, late])) === "late") break;
      }
      clearTimeout(timer);
      const left = [...open];
      for (const { info: { kind, ...ctx } } of left) {
        report("CRITICAL", "shutdown.unfinished", `server stopped before this was confirmed: ${kind} — check the database before any fix`, { kind, ...ctx });
      }
      try { await onEnd(); } catch (e) { report("ERROR", "shutdown.end", e, {}); }
      console.log(`Shutdown done in ${Date.now() - t0} ms, not confirmed: ${left.length}`);
      // the last messages (balance, confirmed amounts) leave for the players
      setTimeout(() => exit(left.length ? 1 : 0), 100);
    },
  };
  return self;
}

module.exports = { createShutdown };
