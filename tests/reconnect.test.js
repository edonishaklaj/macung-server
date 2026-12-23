// Pika 02: rilidhja e lojtarëve pas humbjes së internetit.
// Starts the real server (child process) with short timers and a fake Supabase,
// then plays with real socket.io clients that lose and get back the connection.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { io: ioc } = require("socket.io-client");
const { netDrop, netBack } = require("./helpers/harness");

const GRACE_MS = 1500;      // RECONNECT_GRACE_MS
const OFFLINE_TURN_MS = 400; // OFFLINE_TURN_MS
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ── fake Supabase: accounts and balances (euro cents) ───────────────────────
const balances = {};
const ids = {};
function uid(token) {
  if (!ids[token]) {
    const n = String(Object.keys(ids).length + 1).padStart(12, "0");
    ids[token] = `00000000-0000-4000-8000-${n}`;
    balances[ids[token]] = 10000;
  }
  return ids[token];
}
const total = () => Object.values(balances).reduce((a, b) => a + b, 0);
const supa = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const send = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/auth/v1/user") {
      const token = req.headers.authorization.slice(7);
      if (!token.startsWith("t-")) { res.writeHead(401); return res.end("{}"); }
      return send({ id: uid(token), is_anonymous: false });
    }
    // the balance read before a new round (like the harness)
    if (req.url.startsWith("/rest/v1/profiles?")) {
      const id = new globalThis.URL(req.url, "http://x").searchParams.get("id").replace(/^eq\./, "");
      return send(id in balances ? [{ balance: balances[id] }] : []);
    }
    const b = body ? JSON.parse(body) : {};
    if (req.url.endsWith("/debit_online_chips")) {
      const d = Math.min(balances[b.p_user] || 0, b.p_amount);
      balances[b.p_user] -= d;
      return send({ debited: d, balance: balances[b.p_user] });
    }
    if (req.url.endsWith("/apply_online_chips")) {
      balances[b.p_user] = (balances[b.p_user] || 0) + b.p_delta;
      return send(balances[b.p_user]);
    }
    return send(true);
  });
});

let server, URL;
test.before(async () => {
  await new Promise((r) => supa.listen(0, r));
  const port = await require("./helpers/harness").freePort();
  URL = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: {
      ...process.env, PORT: String(port),
      SUPABASE_URL: `http://127.0.0.1:${supa.address().port}`,
      SUPABASE_SERVICE_ROLE_KEY: "test",
      RECONNECT_GRACE_MS: String(GRACE_MS),
      OFFLINE_TURN_MS: String(OFFLINE_TURN_MS),
      TURN_TIMEOUT_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((r) => server.stdout.on("data", (d) => { if (String(d).includes("port")) r(); }));
});
const allSockets = [];
test.after(() => { allSockets.forEach((s) => s.close()); server.kill(); supa.close(); });

// ── a player: a socket.io client that rejoins by itself like the game does ──
function player(name) {
  const p = { name, events: [], hand: [], state: null };
  p.connect = () => {
    const s = ioc(URL, { transports: ["websocket"], reconnectionDelay: 50, reconnectionDelayMax: 100, forceNew: true });
    p.s = s;
    allSockets.push(s);
    s.on("roomUpdate", (d) => (p.room = d));
    s.onAny((ev, data) => p.events.push({ ev, data }));
    s.on("gameUpdate", (d) => (p.state = d));
    s.on("yourHand", ({ hand }) => (p.hand = hand));
    // same as the game (App.jsx): on reconnect → rejoinRoom with the token
    s.io.on("reconnect", () => { if (p.code) p.rejoin(); });
    return s;
  };
  p.emit = (ev, data) => new Promise((r) => p.s.emit(ev, data, r));
  p.rejoin = () => p.emit("rejoinRoom", { code: p.code, token: p.token, accessToken: "t-" + p.name }).then((res) => (p.rejoinRes = res));
  // Internet drops (server sees the connection close); comes back after `ms`
  p.dropFor = async (ms) => {
    netDrop(p.s);
    await wait(ms);
    netBack(p.s);
    await new Promise((r) => p.s.once("connect", r));
    return p.rejoin();
  };
  p.saw = (ev) => p.events.filter((e) => e.ev === ev);
  p.connect();
  return p;
}

async function table(n = 3, tableId = 1) {
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(player(`P${i}${Math.random().toString(36).slice(2, 5)}`));
  const res0 = await ps[0].emit("createRoom", { playerName: ps[0].name, tableId, accessToken: "t-" + ps[0].name });
  Object.assign(ps[0], { code: res0.code, token: res0.token, seat: res0.seat });
  for (const p of ps.slice(1)) {
    const res = await p.emit("joinRoom", { playerName: p.name, code: res0.code, accessToken: "t-" + p.name });
    Object.assign(p, { code: res.code, token: res.token, seat: res.seat });
  }
  ps[0].s.emit("startGame", { code: res0.code });
  await until(() => ps.every((p) => p.state && p.hand.length >= 14));
  return ps;
}
async function until(fn, ms = 3000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout: " + fn); await wait(10); }
}
const bySeat = (ps, seat) => ps.find((p) => p.seat === seat);
const cur = (ps) => bySeat(ps, ps[0].state.current);
const close = (ps) => ps.forEach((p) => p.s.close());
// Server-side players (from a fresh state broadcast)
const seats = (p) => p.state.players.map((x) => x.seat).sort();

// Plays one normal move for the current player (dealer opens with a discard)
async function move(ps) {
  const p = cur(ps);
  const round = p.state.roundNum, before = ps[0].events.length;
  if (p.state.phase === "draw") { p.s.emit("drawDeck", { code: p.code }); await until(() => p.state.phase === "discard"); }
  const c = p.hand.find((x) => !x.isJoker);
  p.s.emit("discardCard", { code: p.code, cardId: c.id });
  await until(() => ps[0].events.length > before && ps[0].state.roundNum === round && ps[0].state.phase === "draw");
}

test("1. internet drops mid-game → same seat, same cards, others told", async () => {
  const ps = await table(3);
  await move(ps);                                 // dealer discards
  const a = ps.find((p) => p !== cur(ps));          // not on turn
  const handIds = a.hand.map((c) => c.id).sort();
  const res = await a.dropFor(300);
  assert.equal(res.seat, a.seat);
  assert.equal(res.pending, false);
  await until(() => a.hand.length > 0);
  assert.deepEqual(a.hand.map((c) => c.id).sort(), handIds);
  const other = ps.find((p) => p !== a);
  await until(() => other.saw("playerBack").length === 1);
  assert.equal(other.saw("playerOffline")[0].data.name, a.name);
  assert.equal(other.saw("playerBack")[0].data.name, a.name);
  assert.deepEqual(seats(other), ps.map((p) => p.seat).sort());   // no duplicate player
  // the player can play on with the new connection
  while (cur(ps) !== a) await move(ps);
  await move(ps);
  close(ps);
});

test("2. Wi-Fi → mobile: new connection rejoins while the old one is still open", async () => {
  const ps = await table(2);
  const a = ps[1];
  const old = a.s;
  const handIds = a.hand.map((c) => c.id).sort();
  a.connect();                                     // new socket, old not closed yet
  await new Promise((r) => a.s.once("connect", r));
  const res = await a.rejoin();
  assert.equal(res.seat, a.seat);
  await until(() => a.hand.length > 0);
  assert.deepEqual(a.hand.map((c) => c.id).sort(), handIds);
  // old connection can no longer play for the seat
  const st = JSON.stringify(ps[0].state);
  if (cur(ps) === a) old.emit("drawDeck", { code: a.code });
  await wait(150);
  assert.equal(JSON.stringify(ps[0].state), st);
  old.close();                                     // old one finally dies
  await wait(200);
  assert.equal(ps[0].saw("playerLeft").length, 0);
  assert.equal(ps[0].saw("playerOffline").length, 0);
  assert.equal(ps[0].state.players.length, 2);
  await move(ps); await move(ps);                  // game goes on normally
  close(ps); old.close();
});

test("3/4. screen off / WhatsApp (transport closes, client reconnects by itself)", async () => {
  const ps = await table(3);
  const a = ps[2];
  const handIds = a.hand.map((c) => c.id).sort();
  a.rejoinRes = null;
  a.s.io.engine.close();                           // what a frozen/backgrounded tab gets
  await until(() => a.rejoinRes);
  assert.equal(a.rejoinRes.seat, a.seat);
  await until(() => a.hand.length > 0);
  assert.deepEqual(a.hand.map((c) => c.id).sort(), handIds);
  assert.equal(ps[0].state.players.length, 3);
  close(ps);
});

test("5. drops on own turn → server plays for them, they come back in the round", async () => {
  const ps = await table(3);
  await move(ps);
  const a = cur(ps);
  const n = a.hand.length;
  netDrop(a.s);
  await until(() => ps[0].state.current !== a.seat, OFFLINE_TURN_MS + 1500);  // auto move
  netBack(a.s);
  await new Promise((r) => a.s.once("connect", r));
  const res = await a.rejoin();
  assert.equal(res.seat, a.seat);
  await until(() => a.state.current !== a.seat && a.hand.length === n);
  assert.equal(ps[0].saw("playerLeft").length, 0);
  close(ps);
});

test("6. comes back after taking the 15th card → may still discard / close", async () => {
  const ps = await table(3);
  await move(ps);
  const a = cur(ps);
  a.s.emit("drawDeck", { code: a.code });
  await until(() => a.hand.length === 15);
  const handIds = a.hand.map((c) => c.id).sort();
  const res = await a.dropFor(100);                // back before the offline timer
  assert.equal(res.seat, a.seat);
  await until(() => a.state.phase === "discard" && a.state.current === a.seat);
  assert.deepEqual(a.hand.map((c) => c.id).sort(), handIds);
  await move(ps);                                  // discards the 15th
  assert.equal(a.hand.length, 14);
  close(ps);
});

test("7. comes back after surrendering → no second fee, others told", async () => {
  const ps = await table(3);
  await move(ps);                                   // dealer discards
  const a = cur(ps);                                // first to draw → may surrender
  a.s.emit("surrender", { code: a.code });
  await until(() => ps[0].saw("playerSurrendered").length === 1);
  await wait(200);
  const after = total();
  const balA = balances[ids["t-" + a.name]];
  const other = ps.find((p) => p !== a);
  await a.dropFor(300);
  assert.equal(a.rejoinRes.seat, a.seat);
  assert.equal(balances[ids["t-" + a.name]], balA);  // no second fee
  assert.equal(total(), after);
  await until(() => other.saw("playerBack").length === 1);
  assert.equal(other.saw("playerOffline").length, 1);   // others told it dropped
  close(ps);
});

test("8. between two rounds → kept, dealt into the next round; chips not doubled", async () => {
  const ps = await table(2);
  const t0 = total();
  // a player leaves mid-round on purpose? no — end the round with a surrender
  await move(ps);
  const s = cur(ps);
  s.s.emit("surrender", { code: s.code });
  await until(() => ps.every((p) => p.saw("gameFinished").length === 1));
  await wait(200);
  assert.equal(total(), t0);                        // fee moved, nothing created
  const w = ps.find((p) => p !== s);
  await w.dropFor(300);
  assert.equal(w.rejoinRes.seat, w.seat);
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(ps[0].saw("playerLeft").length, 0);
  assert.equal(total(), t0);
  close(ps);
});

test("away longer than the grace time mid-round → leaves, rejoin refused, game goes on", async () => {
  const ps = await table(3);
  const a = ps[2];
  const res = await a.dropFor(GRACE_MS + 600);
  assert.ok(res.error);
  await until(() => ps[0].saw("playerLeft").length === 1);
  await until(() => ps[0].room.players.length === 2);
  await move(ps); await move(ps);                  // the two others play on
  close(ps);
});

test("pending player (joined mid-round) drops and comes back before the next deal", async () => {
  const ps = await table(2);
  const q = player("Q" + Math.random().toString(36).slice(2, 5));
  const r = await q.emit("joinRoom", { playerName: q.name, code: ps[0].code, accessToken: "t-" + q.name });
  Object.assign(q, { code: r.code, token: r.token, seat: r.seat });
  assert.equal(r.pending, true);
  const res = await q.dropFor(200);
  assert.equal(res.seat, q.seat);
  assert.equal(res.pending, true);
  close([...ps, q]);
});

test("pending player still away at the next deal → loses the place, others play on", async () => {
  const ps = await table(2);
  const q = player("Q" + Math.random().toString(36).slice(2, 5));
  const r = await q.emit("joinRoom", { playerName: q.name, code: ps[0].code, accessToken: "t-" + q.name });
  Object.assign(q, { code: r.code, token: r.token, seat: r.seat });
  netDrop(q.s);
  await until(() => ps[0].saw("playerOffline").length === 1);
  await move(ps);
  const s = cur(ps);
  s.s.emit("surrender", { code: s.code });
  await until(() => ps.every((p) => p.saw("gameFinished").length === 1));
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(ps[0].state.players.length, 2);
  assert.equal(ps[0].saw("playerLeft").length, 1);
  netBack(q.s);
  await new Promise((res) => q.s.once("connect", res));
  assert.ok((await q.rejoin()).error);
  close([...ps, q]);
});
