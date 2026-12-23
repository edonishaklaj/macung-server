// Players for the load test, 4 per table, like the real page: one connection for
// the game and one for /presence, WebSocket. A turn takes 3–6 s, like a person.
const { io } = require("socket.io-client");
const { URL_, FROM, COUNT, RAMP_MS, ROUND_MS } = process.env;
const rnd = (a, b) => a + Math.random() * (b - a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let m = fresh();
function fresh() { return { move: [], join: [], back: [], rounds: 0, lost: 0, failed: 0, timeouts: 0, why: [] }; }
const players = [];

function player(n) {
  const p = { n, token: "t-" + n, hand: [], state: null };
  const opts = { transports: ["websocket"], forceNew: true, reconnection: false, timeout: 60000, extraHeaders: { "x-forwarded-for": `10.${n >> 8}.${n & 255}.1` } };
  p.open = () => new Promise((ok, no) => {
    const s = (p.s = io(URL_, opts));
    p.seen = io(URL_ + "/presence", { ...opts, auth: { token: p.token } });
    s.on("connect", ok); s.on("connect_error", no);
    s.on("disconnect", () => { if (!p.dropped) m.lost++; });
    s.on("yourHand", (d) => (p.hand = d.hand));
    s.on("gameUpdate", (d) => { p.state = d; p.lastEnd = false; turn(p); });
    s.on("gameFinished", () => { p.lastEnd = true; if (p.seat === 0) m.rounds++; setTimeout(() => s.emit("rematchAccept", { code: p.code }, () => {}), rnd(1000, 4000)); });
  });
  p.ask = (ev, body) => Promise.race([new Promise((r) => p.s.emit(ev, body, r)), wait(60000).then(() => ({ error: "timeout" }))]);
  p.drop = () => { p.dropped = true; clearTimeout(p.timer); p.timer = null; p.s.io.engine?.close(); p.seen.io.engine?.close(); };
  return p;
}
// time from the player's click until their own screen shows it
function click(p, ev, body, done) {
  const t = Date.now(), s = p.s;
  s.emit(ev, body);
  const over = setTimeout(() => { s.off("gameUpdate", seen); s.off("gameFinished", seen); if (s === p.s && s.connected) { m.timeouts++; m.move.push(15000); } }, 15000);
  function seen(d) { if (!done(d)) return; clearTimeout(over); s.off("gameUpdate", seen); s.off("gameFinished", seen); m.move.push(Date.now() - t); }
  s.on("gameUpdate", seen); s.on("gameFinished", seen);
}
function turn(p) {
  const st = p.state;
  if (st.current !== p.seat || p.timer || st.phase === "ended") return;
  p.timer = setTimeout(() => {
    p.timer = null;
    const st = p.state;
    if (st.current !== p.seat) return;
    if (st.phase === "draw") return click(p, "drawDeck", { code: p.code }, (d) => d.phase !== "draw" || d.current !== p.seat);
    if (Date.now() > p.table.endAt) { p.table.endAt = Date.now() + ROUND_MS * rnd(0.7, 1.3); return click(p, "finishGame", { code: p.code, type: "kent" }, (d) => !!d.winnerName); }
    const c = p.hand.find((x) => !x.isJoker);
    if (c) click(p, "discardCard", { code: p.code, cardId: c.id }, (d) => d.current !== p.seat);
  }, rnd(1500, 3000) + (st.deal ? st.deal.introMs - st.deal.elapsedMs : 0));
}
async function table(from) {
  const t = { endAt: Date.now() + ROUND_MS * rnd(0.3, 1.3) };
  for (let i = 0; i < 4 && from + i < +FROM + +COUNT; i++) {
    const p = player(from + i); p.table = t; players.push(p);
    const at = Date.now();
    try {
      await p.open();
      const r = i === 0 ? await p.ask("createRoom", { playerName: "P" + p.n, tableId: 1, accessToken: p.token })
        : await p.ask("joinRoom", { playerName: "P" + p.n, code: t.code, accessToken: p.token });
      if (r.error) throw new Error(r.error);
      t.code = r.code; Object.assign(p, { code: r.code, seat: r.seat, seatToken: r.token, ready: true });
      m.join.push(Date.now() - at);
      if (i === 0) t.host = p;
    } catch { m.failed++; if (i === 0) return; }
  }
  t.host.s.emit("startGame", { code: t.code });
}
async function reconnect(share) {
  const out = players.filter((p) => p.ready && Math.random() < share);
  out.forEach((p) => p.drop());
  await wait(1000);
  await Promise.all(out.map(async (p) => {
    let why;
    await wait(rnd(0, 1000)); // like the page: the first retry after 0.5–1.5 s
    const at = Date.now();
    for (let i = 0; i < 6; i++) {
      try {
        p.dropped = true; await p.open(); p.dropped = false;
        const r = await p.ask("rejoinRoom", { code: p.code, token: p.seatToken, accessToken: p.token });
        if (r.error) throw new Error(r.error);
        m.back.push(Date.now() - at); return;
      } catch (e) { why = e.message; p.s.close(); p.seen.close(); await wait(rnd(1000, 3000)); }
    }
    m.failed++; m.why.push(`${why} (${p.state?.phase}, was ${p.lastEnd ? "after a round" : "in a round"})`);
  }));
}
process.on("message", async (x) => {
  if (x === "take") { process.send({ m }); m = fresh(); }
  else if (x.drop) { await reconnect(x.drop); process.send({ done: true }); }
  else if (x === "end") process.exit(0);
});
(async () => {
  const all = [];
  for (let i = 0; i < COUNT; i += 4) { all.push(table(+FROM + i)); await wait((RAMP_MS * 4) / COUNT); }
  await Promise.all(all);
  process.send({ done: true });
})();
