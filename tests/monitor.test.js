// Pika 09: error monitoring. Reports are lines "[MONITOR] {json}" in the server
// log. Tested: privacy (nothing private is written), grouping of identical
// errors, limits, game-state checks, the stuck-table watchdog, the browser
// report endpoint, an unreachable database and a failed payment.
// Fake database and test accounts only.
process.env.MONITOR_MAX_PER_MIN = "100000";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const monitor = require("../monitor");
const { checkRoom, watchRooms } = require("../gameCheck");
const { harness, until, wait } = require("./helpers/harness");

const quiet = (fn) => { const e = console.error, w = console.warn; console.error = console.warn = () => {}; try { return fn(); } finally { console.error = e; console.warn = w; } };
// run fn, return the reports it wrote (repeat counters reset first)
function reportsOf(fn) {
  quiet(() => monitor.flushRepeats(true));
  const before = monitor.recent().length;
  quiet(fn);
  return monitor.recent().slice(before);
}

test("1. Private data is never written: emails, tokens, keys, ids, unknown fields", () => {
  const out = reportsOf(() => monitor.report("ERROR", "auth.login", "login failed for ana@example.com Bearer abc.def.ghi token=SECRET123 " +
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sflKxwRJSMeKKF2QT4fwpM password: hunter2 " +
    "id 123e4567-e89b-12d3-a456-426614174000 key " + "x".repeat(40) + " https://a.b/c?access_token=zzz",
  { email: "ana@example.com", token: "t", hand: ["A♠"], code: "ABC234", phase: "draw", seat: 2 }));
  assert.equal(out.length, 1);
  const line = JSON.stringify(out[0]);
  for (const bad of ["ana@example.com", "SECRET123", "eyJhbGci", "hunter2", "123e4567", "x".repeat(40), "zzz", "A♠", "ABC234", '"token"', '"email"'])
    assert.ok(!line.includes(bad), "not in the report: " + bad + " — " + line);
  assert.equal(out[0].phase, "draw"); assert.equal(out[0].seat, 2);
  assert.ok(out[0].t && out[0].v !== undefined && out[0].count === 1);
});

test("2. Room and account refs: no room code, no account id, but the same ref every time", () => {
  assert.notEqual(monitor.roomRef("ABC234"), "ABC234");
  assert.equal(monitor.roomRef("ABC234"), monitor.roomRef("ABC234"));
  const id = "123e4567-e89b-12d3-a456-426614174000";
  const ref = monitor.userRef(id);
  assert.equal(ref, "u" + crypto.createHash("sha256").update(id).digest("hex").slice(0, 12), "the owner can find the account with sha256");
  assert.ok(!ref.includes("123e4567"));
});

test("3. The same error 500 times → 1 line + 1 'repeated' line with the count", () => {
  const out = reportsOf(() => {
    for (let i = 0; i < 500; i++) monitor.report("WARNING", "socket.connect", "same thing", { seat: 1 });
    monitor.flushRepeats(true);
  });
  assert.equal(out.length, 2);
  assert.equal(out[0].count, 1);
  assert.equal(out[1].repeated, true);
  assert.equal(out[1].count, 499);
});

test("4. Monitoring never throws, whatever it gets", () => {
  const circ = {}; circ.self = circ;
  assert.doesNotThrow(() => quiet(() => {
    monitor.report(undefined, undefined, undefined, undefined);
    monitor.report("NOPE", "x".repeat(200), circ, circ);
    monitor.report("ERROR", "a", new Error("boom"), { stack: monitor.shortStack(new Error("x")), where: Symbol.iterator.toString() });
    monitor.report("ERROR", "a", "b", null);
  }));
});

// a correct room in the middle of a round
function room({ players = 3 } = {}) {
  const ids = [];
  for (const s of ["S", "H", "D", "C"]) for (let v = 1; v <= 13; v++) for (const c of [0, 1]) ids.push(`${v}${s}_${c}`);
  ids.push("JK_0", "JK_1");
  const deck = ids.map((id) => ({ id }));
  const r = { code: "ROOM42", tableId: 1, roundNum: 3, phase: "draw", started: true, roundEnded: false, current: 0,
    players: [], pending: [], deck: [], discard: [], playerDiscards: { 0: [], 1: [], 2: [], 3: [] }, surrendered: new Set(), leavers: [] };
  for (let i = 0; i < players; i++) r.players.push({ seat: [0, 3, 2, 1][i], hand: deck.splice(0, 14) });
  r.discard = deck.splice(0, 2);
  r.playerDiscards[3] = [r.discard[1]];
  r.deck = deck;
  return r;
}

test("5. Game checks: a correct room → no report", () => {
  assert.deepEqual(reportsOf(() => checkRoom(room(), "test")), []);
  const r = room(); r.phase = "discard"; r.players[0].hand.push(r.deck.shift());
  assert.deepEqual(reportsOf(() => checkRoom(r, "test")), [], "15 cards for the player who drew");
});

test("6. Game checks: duplicated card, lost card, wrong hand, 5 players, shared seat, turn on nobody, card shown not on the pile", () => {
  const cats = (r) => reportsOf(() => checkRoom(r, "test")).map((x) => `${x.level} ${x.cat} ${x.msg}`);
  let r = room(); r.players[1].hand[0] = r.players[0].hand[0];
  let got = cats(r);
  assert.ok(got.includes("CRITICAL game.cards duplicated cards"), got);
  r = room(); r.deck.pop();
  assert.ok(cats(r).includes("ERROR game.cards cards missing or extra"));
  r = room(); r.deck.push(r.players[1].hand.pop());
  assert.ok(cats(r).some((x) => x.startsWith("ERROR game.hand")));
  r = room({ players: 4 }); r.pending.push({ seat: 1, hand: [] });
  got = cats(r);
  assert.ok(got.includes("ERROR game.players more than 4 players in a room"), got);
  assert.ok(got.some((x) => x.startsWith("ERROR game.seats")), got);
  r = room(); r.current = 1;
  assert.ok(cats(r).some((x) => x.startsWith("CRITICAL game.turn")));
  r = room(); r.playerDiscards[0] = [{ id: "nope" }];
  assert.ok(cats(r).some((x) => x.startsWith("WARNING game.discards")));
  // the report says where, never which cards
  r = room(); r.deck.pop();
  const rep = reportsOf(() => checkRoom(r, "test"))[0];
  assert.equal(rep.room, monitor.roomRef("ROOM42"));
  assert.ok(!JSON.stringify(rep).includes("ROOM42") && !/\d+[SHDC]_\d/.test(JSON.stringify(rep)));
});

test("7. A player who surrendered and then left takes the cards out of play → no false alarm", () => {
  const r = room(); const gone = r.players.pop(); r.surrendered.add(gone.seat);
  assert.deepEqual(reportsOf(() => checkRoom(r, "test")), []);
  const r2 = room(); const left = r2.players.pop(); r2.leavers.push(left); // left mid-round: cards still counted
  assert.deepEqual(reportsOf(() => checkRoom(r2, "test")), []);
});

test("8. Watchdog: round not moving → CRITICAL once; next round never started → ERROR", () => {
  let t = 1_000_000;
  const r = room(); r.lastMoveAt = t;
  const rooms = { A: r };
  assert.deepEqual(reportsOf(() => watchRooms(rooms, { turnMs: 40000, now: () => t })), []);
  t += 40000 + 31000;
  let out = reportsOf(() => watchRooms(rooms, { turnMs: 40000, now: () => t }));
  assert.equal(out.length, 1); assert.equal(out[0].level, "CRITICAL"); assert.equal(out[0].cat, "game.stuck");
  t += 30000;
  assert.deepEqual(reportsOf(() => watchRooms(rooms, { turnMs: 40000, now: () => t })), [], "reported once per stop");
  const e = room(); e.roundEnded = true; e.readyTimer = {};
  const rooms2 = { B: e };
  reportsOf(() => watchRooms(rooms2, { turnMs: 40000, now: () => t }));
  t += 61000;
  out = reportsOf(() => watchRooms(rooms2, { turnMs: 40000, now: () => t }));
  assert.equal(out.length, 1); assert.equal(out[0].cat, "round.start");
});

// ── with the real server ──────────────────────────────────────────────────
let h;
test.before(async () => {
  h = harness({ CHIPS_RETRY_MS: "20,20" }, { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
  await h.start();
});
test.after(() => h.stop());
test.afterEach(() => { h.hook = null; });

const post = (body, origin = "https://macung.com", type = "text/plain") =>
  fetch(h.URL + "/client-errors", { method: "POST", headers: { "Content-Type": type, ...(origin ? { Origin: origin } : {}) }, body });

test("9. Browser reports reach the server log, cleaned; only from the game's own sites", async () => {
  const res = await post(JSON.stringify({ reports: [
    { level: "ERROR", cat: "js", msg: "TypeError x at ana@example.com eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk", count: 7,
      ctx: { mode: "online", phase: "draw", players: 3, browser: "Chrome", os: "Android", device: "mobile", v: "abc1234", session: "s1x", email: "ana@example.com", hand: ["A♠"], token: "zz" } },
  ] }));
  assert.equal(res.status, 204);
  await until(() => h.reports().some((r) => r.cat === "client.js"));
  const r = h.reports().find((x) => x.cat === "client.js");
  assert.equal(r.src, "client"); assert.equal(r.level, "ERROR"); assert.equal(r.got, 7); assert.equal(r.mode, "online");
  const line = JSON.stringify(r);
  for (const bad of ["ana@example.com", "eyJhbGci", "A♠", '"token"', '"email"', '"hand"']) assert.ok(!line.includes(bad), bad);
  assert.equal((await post("{}", "https://evil.example")).status, 403);
  assert.equal((await post("{}", null)).status, 403);
  assert.equal((await post("not json")).status, 400);
  assert.equal((await post(JSON.stringify({ reports: [{ level: "WARNING", cat: "sw", msg: "json body" }] }), "https://macung.com", "application/json")).status, 204);
  await until(() => h.reports().some((x) => x.cat === "client.sw"));
});

test("10. Browser reports: at most 30 requests per address per 10 minutes; the game keeps working", async () => {
  const codes = [];
  for (let i = 0; i < 35; i++) codes.push((await post(JSON.stringify({ reports: [{ level: "WARNING", cat: "spam", msg: "m" + i }] }))).status);
  assert.ok(codes.includes(429), "limited");
  assert.ok(codes.filter((c) => c === 204).length <= 30);
  const ps = await h.table(2, 1); // the game still works
  assert.ok(ps.every((p) => p.hand.length >= 14));
  ps.forEach((p) => p.s.disconnect());
});

test("11. Failed payment (database answers 429 every time) → CRITICAL UNPAID with refs only, retries as WARNING", async () => {
  h.hook = (fn) => (fn === "apply_online_chips" ? { status: 429 } : null);
  const ps = await h.table(2, 1);
  const d = ps.find((p) => p.seat === ps[0].state.current);
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  await until(() => h.reports().some((r) => r.cat === "chips.unpaid" && r.room === h.roomRef(d.code)), 8000);
  const un = h.reports().find((r) => r.cat === "chips.unpaid" && r.room === h.roomRef(d.code));
  assert.equal(un.level, "CRITICAL");
  assert.equal(un.user, "u" + crypto.createHash("sha256").update(h.ids["t-" + d.name]).digest("hex").slice(0, 12));
  assert.equal(un.room, h.roomRef(d.code));
  assert.ok(h.reports().some((r) => r.cat === "db.retry" && r.level === "WARNING"));
  assert.ok(h.reports().some((r) => r.cat === "db.rpc" && r.level === "ERROR" && r.rpc === "apply_online_chips"));
  // nothing private anywhere in the whole server log
  const all = h.logs.join("\n");
  for (const p of ps) for (const bad of [p.code, p.token, "t-" + p.name, h.ids["t-" + p.name]]) assert.ok(!all.includes(bad), "not in the log: " + bad);
  assert.ok(!all.includes(JSON.stringify(d.hand[0].id)), "no cards");
  ps.forEach((p) => p.s.disconnect());
});

test("12. A normal game with moves, a lost connection and a return → no game alarm", async () => {
  const ps = await h.table(3, 1);
  const before = h.reports().length;
  for (let i = 0; i < 6; i++) {
    const p = ps.find((x) => x.seat === ps[0].state.current);
    p.s.emit("drawDeck", { code: p.code });
    await until(() => p.state.phase === "discard" && p.state.current === p.seat);
    const c = p.hand.find((x) => !x.isJoker);
    p.s.emit("discardCard", { code: p.code, cardId: c.id });
    await until(() => ps[0].state.phase === "draw" && ps[0].state.current !== p.seat);
  }
  ps[1].drop(); await wait(300); await ps[1].back();
  await wait(300);
  const game = h.reports().slice(before).filter((r) => /^(game|round|chips|server)\./.test(r.cat));
  assert.deepEqual(game, []);
  ps.forEach((p) => p.s.disconnect());
});

test("13. Database unreachable → the account check is reported, the player still plays (as guest)", async () => {
  const h2 = harness({ SUPABASE_URL: "http://127.0.0.1:9" });
  await h2.start();
  try {
    const p = h2.player("Z" + Math.random().toString(36).slice(2, 6));
    const res = await p.emit("createRoom", { playerName: p.name, tableId: 1, accessToken: "t-" + p.name });
    assert.ok(res.code, "room created");
    await until(() => h2.reports().some((r) => r.cat === "auth.verify" && r.level === "ERROR"));
    assert.ok(!h2.logs.join("\n").includes("t-" + p.name), "the access token is not logged");
  } finally { h2.stop(); }
});
