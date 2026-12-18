// Pika 11: rikthimi në lojë pas rifreskimit të faqes (refresh).
// A refreshed page has a NEW connection and no game state: it sends
// rejoinRoom {code, token, fresh:true} with what it kept in sessionStorage.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, cur, move, netDrop } = require("./helpers/harness");

const GRACE_MS = 1500;
// any 15-card hand counts as Kent here, so a round can be closed on demand
const h = harness({ RECONNECT_GRACE_MS: String(GRACE_MS), OFFLINE_TURN_MS: "60000", CHIPS_IDEMPOTENT: "1" },
  { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
test.before(() => h.start());
test.after(() => h.stop());
test.afterEach(() => h.sockets.forEach((s) => s.close()));

const ids = (hand) => hand.map((c) => c.id).sort().join(",");

// The page is closed by a refresh (the server only sees the transport close),
// then the new page connects and rejoins with the stored code + token.
async function refresh(p, { fresh = true } = {}) {
  netDrop(p.s);
  await wait(60);
  p.state = null; p.hand = []; p.events = [];
  p.connect();
  p.s.io.off("reconnect");
  await new Promise((r) => p.s.once("connect", r));
  p.rejoinRes = await p.emit("rejoinRoom", { code: p.code, token: p.token, fresh, accessToken: "t-" + p.name });
  return p.rejoinRes;
}

test("1. refresh on my turn → same seat, same cards, still my turn", async () => {
  const ps = await h.table(3);
  await move(ps);
  const a = cur(ps);
  const before = ids(a.hand);
  const res = await refresh(a);
  assert.deepEqual(res, { code: a.code, seat: a.seat, pending: false });
  await until(() => a.state && a.hand.length);
  assert.equal(ids(a.hand), before);
  assert.equal(a.state.current, a.seat);
  assert.equal(ps[0].state.players.length, 3);           // no duplicate player
  await move(ps);                                          // and plays on
});

test("2. refresh on the opponent's turn, and after drawing the 15th card", async () => {
  const ps = await h.table(2);
  await move(ps);
  const other = ps.find((p) => p !== cur(ps));
  const before = ids(other.hand);
  await refresh(other);
  await until(() => other.state && other.hand.length);
  assert.equal(ids(other.hand), before);
  // the player on turn draws (15 cards), then refreshes before discarding
  const a = cur(ps);
  a.s.emit("drawDeck", { code: a.code });
  await until(() => a.hand.length === 15);
  const fifteen = ids(a.hand);
  await refresh(a);
  await until(() => a.state && a.hand.length);
  assert.equal(a.hand.length, 15);
  assert.equal(ids(a.hand), fifteen);
  assert.equal(a.state.phase, "discard");
  assert.equal(a.state.current, a.seat);
});

test("3. refresh after the round ended → table + result again, paid once", async () => {
  const ps = await h.table(2);
  const a = cur(ps);
  if (a.state.phase === "draw") { a.s.emit("drawDeck", { code: a.code }); await until(() => a.hand.length === 15); }
  a.s.emit("finishGame", { code: a.code, type: "kent" });
  await until(() => ps.every((p) => p.saw("gameFinished").length === 1));
  await wait(300);
  const total = h.total(), rpcs = h.rpc.length;
  const b = ps.find((p) => p !== a);
  await refresh(b);
  await until(() => b.saw("roundResult").length === 1);
  assert.ok(b.state, "table sent again");
  assert.ok(b.hand.length > 0, "cards sent again");
  assert.equal(b.saw("roundResult")[0].data.roundNum, ps[0].saw("gameFinished")[0].data.roundNum);
  await wait(300);
  assert.equal(h.total(), total, "no chips moved by the refresh");
  assert.equal(h.rpc.length, rpcs, "no new payment call");
});

test("4. refresh after surrendering", async () => {
  const ps = await h.table(3);
  await move(ps);                                          // dealer discards, next one may surrender
  const a = cur(ps);
  const o = ps.find((p) => p !== a);
  a.s.emit("surrender", { code: a.code });
  await until(() => o.saw("playerSurrendered").length === 1);
  const total = h.total();
  await refresh(a);
  await until(() => a.state);
  assert.ok(a.state.surrendered.includes(a.seat));
  assert.equal(o.state.players.length, 3);
  await wait(200);
  assert.equal(h.total(), total, "surrender fee not taken twice");
});

test("5. everybody refreshes at the same time → the game goes on", async () => {
  const ps = await h.table(3);
  await move(ps);
  const hands = ps.map((p) => ids(p.hand));
  await Promise.all(ps.map((p) => refresh(p)));
  await until(() => ps.every((p) => p.state && p.hand.length));
  ps.forEach((p, i) => assert.equal(ids(p.hand), hands[i]));
  assert.equal(ps[0].state.players.length, 3);
  await move(ps); await move(ps);
});

test("6. too late (seat gone) or a wrong token → refused", async () => {
  const ps = await h.table(3);
  await move(ps);
  const a = ps.find((p) => p !== cur(ps));
  netDrop(a.s);
  await wait(GRACE_MS + 600);
  a.connect(); a.s.io.off("reconnect");
  await new Promise((r) => a.s.once("connect", r));
  const late = await a.emit("rejoinRoom", { code: a.code, token: a.token, fresh: true, accessToken: "t-" + a.name });
  assert.ok(late.error);
  const b = ps.find((p) => p !== a && p.s.connected);
  const x = h.player("X");
  for (const bad of [{ code: b.code, token: "nope" }, { code: b.code }, { code: b.code, token: 5 }, { code: 7, token: b.token }, { code: b.code, token: "x".repeat(500) }]) {
    const r = await x.emit("rejoinRoom", { ...bad, fresh: true, accessToken: "t-X" });
    assert.ok(r && r.error, JSON.stringify(bad));
  }
  assert.equal(x.saw("yourHand").length, 0, "no cards for a stranger");
});

test("7. two tabs with the same seat → only the newest plays, one player", async () => {
  const ps = await h.table(2);
  const a = ps[1];
  const tab1 = a.s;
  const taken = [];
  tab1.on("sessionTaken", () => taken.push(1));
  // second tab (a duplicated tab copies sessionStorage)
  const t2 = h.player(a.name + "b");
  Object.assign(t2, { code: a.code, token: a.token, seat: a.seat });
  const res = await t2.emit("rejoinRoom", { code: a.code, token: a.token, fresh: true, accessToken: "t-" + a.name });
  assert.equal(res.seat, a.seat);
  await until(() => taken.length === 1);
  assert.equal(ps[0].state.players.length, 2);
  // the old tab no longer gets the table and can't move
  const n = a.events.length;
  await until(() => t2.state && t2.hand.length);
  await move([ps[0], t2]);
  await wait(200);
  assert.equal(a.events.filter((e, i) => i >= n && e.ev === "gameUpdate").length, 0, "old tab still gets updates");
  // the old tab closing does not free the seat
  tab1.close();
  await wait(GRACE_MS + 300);
  assert.equal(ps[0].saw("playerLeft").length, 0);
  // a socket already in another room can't take this seat
  const other = await h.table(2);
  const r2 = await other[0].emit("rejoinRoom", { code: a.code, token: a.token, accessToken: "t-" + a.name });
  assert.ok(r2.error);
});
