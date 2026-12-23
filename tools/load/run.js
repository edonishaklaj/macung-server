// Load test: the real server with the CPU and memory of a Render plan (Linux
// cgroup v1, needs root), a fake Supabase and players in other processes.
//   node tools/load/run.js --plan free --players 100
// Prints one JSON line. Never point it at the live server: it always starts its own.
const { fork, spawn } = require("child_process");
const fs = require("fs"), path = require("path");
const arg = (n, d) => { const i = process.argv.indexOf("--" + n); return i > 0 ? process.argv[i + 1] : d; };
const plan = arg("plan", "free"), N = Number(arg("players", 50)), STEADY = Number(arg("seconds", 40)) * 1000;
const CPU = { free: 0.1, starter: 0.5, standard: 1 }[plan], MB = plan === "standard" ? 2048 : 512;
const RAMP = Math.max(12000, N * 60);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const name = `macung-${plan}-${process.pid}`;
const cg = (kind, f) => `/sys/fs/cgroup/${kind}/${name}/${f}`;
const q = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
const reply = (c, key) => new Promise((r) => { const f = (x) => { if (key in x) { c.off("message", f); r(x[key]); } }; c.on("message", f); });

(async () => {
  for (const kind of ["cpu", "memory", "cpuacct"]) fs.mkdirSync(`/sys/fs/cgroup/${kind}/${name}`, { recursive: true });
  fs.writeFileSync(cg("cpu", "cpu.cfs_period_us"), "100000");
  fs.writeFileSync(cg("cpu", "cpu.cfs_quota_us"), String(CPU * 100000));
  fs.writeFileSync(cg("memory", "memory.limit_in_bytes"), String(MB * 1048576));
  const supa = fork(path.join(__dirname, "supabase.js"));
  const supaPort = await reply(supa, "port");
  const port = 20000 + Math.floor(Math.random() * 9000), log = [];
  const env = { PATH: process.env.PATH, PORT: String(port), SUPABASE_URL: `http://127.0.0.1:${supaPort}`, SUPABASE_SERVICE_ROLE_KEY: "test", NODE_ENV: "production",
    GAME_HISTORY: "1", ADMIN_MODERATION: "1", MONITOR_SALT: "load" };
  const join = ["cpu", "memory", "cpuacct"].map((k) => `echo $$ > ${cg(k, "cgroup.procs")}`).join(" && ");
  const server = spawn("sh", ["-c", `${join} && exec "$0" --require "$1" server.js`, process.execPath, path.join(__dirname, "anyWin.js")], { cwd: path.join(__dirname, "..", ".."), env });
  let dead = null;
  server.on("exit", (c, s) => (dead = s || c));
  const t0 = Date.now();
  for (const o of [server.stdout, server.stderr]) o.on("data", (d) => log.push(...String(d).split("\n")));
  while (!log.some((l) => l.includes("server on port"))) { if (dead !== null || Date.now() - t0 > 60000) throw new Error("server did not start: " + log.join("\n")); await wait(50); }
  const startMs = Date.now() - t0;

  const workers = Math.min(2, Math.ceil(N / 100)), kids = [];
  const share = Math.floor(N / workers / 4) * 4;
  const joined = [];
  for (let i = 0; i < workers; i++) {
    const c = fork(path.join(__dirname, "players.js"), { env: { ...process.env, URL_: `http://127.0.0.1:${port}`, FROM: String(1 + i * share), COUNT: String(i === workers - 1 ? N - i * share : share), RAMP_MS: String(RAMP), ROUND_MS: "60000" } });
    kids.push(c); joined.push(reply(c, "done"));
  }
  const cpu = () => Number(fs.readFileSync(cg("cpuacct", "cpuacct.usage"), "utf8")) / 1e9;
  const throttled = () => { const t = fs.readFileSync(cg("cpu", "cpu.stat"), "utf8"); const f = (k) => Number(new RegExp(k + " (\\d+)").exec(t)[1]); return [f("nr_periods"), f("nr_throttled")]; };
  const rss = () => { try { return Math.round(Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${server.pid}/status`, "utf8"))[1]) / 1024); } catch { return 0; } };
  let peak = 0; const ram = setInterval(() => (peak = Math.max(peak, rss())), 500);
  const count = () => fetch(`http://127.0.0.1:${supaPort}/count`).then((r) => r.json());
  const take = async () => {
    const all = await Promise.all(kids.map((c) => { const p = reply(c, "m"); c.send("take"); return p; }));
    return all.reduce((a, x) => { for (const k in x) a[k] = Array.isArray(x[k]) ? (a[k] || []).concat(x[k]) : (a[k] || 0) + x[k]; return a; }, {});
  };
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  const phase = async (f) => {
    const c = cpu(), [p0, h0] = throttled(), t = Date.now();
    const r = await f();
    const s = (Date.now() - t) / 1000, [p1, h1] = throttled();
    return { r, s, cpuPct: Math.round(((cpu() - c) / s / CPU) * 100), throttledPct: Math.round((100 * (h1 - h0)) / Math.max(1, p1 - p0)) };
  };
  const out = { plan, players: N, startMs };
  const cap = (p, ms) => Promise.race([p.then(() => true), wait(ms).then(() => false)]);

  const ramp = await phase(() => cap(Promise.all(joined), RAMP + 60000));
  let m = await take(), db = await count();
  out.join = { all: ramp.r, seconds: Math.round(ramp.s), cpuPct: ramp.cpuPct, p50: q(m.join, 0.5), p95: q(m.join, 0.95), failed: m.failed, db: sum(db), dbPerSecond: +(sum(db) / ramp.s).toFixed(1) };

  await wait(8000); await take(); await count(); // first deals are over
  const steady = await phase(() => wait(STEADY));
  m = await take(); db = await count();
  out.play = { cpuPct: steady.cpuPct, throttledPct: steady.throttledPct, moves: m.move.length, p50: q(m.move, 0.5), p95: q(m.move, 0.95), p99: q(m.move, 0.99), noAnswer15s: m.timeouts, lost: m.lost, rounds: m.rounds,
    dbPerRound: m.rounds ? +(sum(db) / m.rounds).toFixed(1) : null, dbPerMinute: Math.round((sum(db) / steady.s) * 60), db };

  for (const share of [0.25, 1]) {
    const back = await phase(() => cap(Promise.all(kids.map((c) => { const p = reply(c, "done"); c.send({ drop: share }); return p; })), 60000));
    m = await take(); db = await count();
    out[share === 1 ? "reconnectAll" : "reconnect25"] = { all: back.r, returned: m.back.length, failed: m.failed, why: [...new Set(m.why)], seconds: Math.round(back.s), cpuPct: back.cpuPct, p50: q(m.back, 0.5), p95: q(m.back, 0.95), max: q(m.back, 1), dbPeak: sum(db) };
    await wait(3000); await take();
  }
  clearInterval(ram);
  out.ramPeakMb = peak; out.serverDied = dead;
  out.reports = {};
  for (const l of log) if (l.startsWith("[MONITOR] ")) { const r = JSON.parse(l.slice(10)); const k = r.level + " " + r.cat; out.reports[k] = (out.reports[k] || 0) + 1; }
  console.log(JSON.stringify(out));
  kids.forEach((c) => c.send("end")); supa.kill(); server.kill("SIGKILL");
  await wait(300);
  for (const kind of ["cpu", "memory", "cpuacct"]) try { fs.rmdirSync(`/sys/fs/cgroup/${kind}/${name}`); } catch { /* same mount or already gone */ }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
