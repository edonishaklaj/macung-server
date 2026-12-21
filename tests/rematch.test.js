// Pika 48: revanshi me të njëjtët lojtarë — same room, code, table and fees;
// a 30 s countdown on the server (short here), who accepted / waits / left,
// the chips check, the host's role, timeouts, alone in the room, reconnects,
// and every game paid once.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, bySeat } = require("./helpers/harness");

const MS = 1500;
const h = harness({ REMATCH_MS: String(MS), RECONNECT_GRACE_MS: "5000" },
  { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
test.before(() => h.start());
test.after(() => h.stop());
test.afterEach(() => { h.balanceDown = null; h.sockets.forEach((s) => s.close()); });

const T1 = { surrender: 50, kent: 100, macung: 200 };
const last = (p, ev) => p.saw(ev).at(-1)?.data;
const statusOf = (p, q) => last(p, "rematchUpdate")?.players.find((x) => x.seat === q.seat)?.status;
const sum = (ps) => ps.reduce((a, p) => a + h.balanceOf(p), 0);
const applies = (ps) => h.rpc.filter((x) => x.fn === "apply_online_chips" && ps.some((p) => x.body.p_user === h.ids["t-" + p.name]));

// The dealer closes the game at once with Kent (any hand wins in this test)
async function finish(ps) {
  const d = bySeat(ps, ps[0].state.current);
  const n = new Map(ps.map((p) => [p, [p.saw("gameFinished").length, p.saw("paymentsSettled").length]]));
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  await until(() => ps.every((p) => p.saw("gameFinished").length === n.get(p)[0] + 1));
  await until(() => ps.every((p) => last(p, "rematchUpdate")?.roundNum === p.state.roundNum));
  await until(() => ps[0].saw("paymentsSettled").length === n.get(ps[0])[1] + 1);
  return d;
}
const accept = (ps) => Promise.all(ps.map((p) => p.emit("rematchAccept", { code: p.code })));
async function dealt(ps, roundNum) {
  // the new hand comes right after the new table
  await until(() => ps.every((p) => p.state.roundNum === roundNum && p.hand.length === (p.seat === p.state.dealer ? 15 : 14)), 5000);
  const st = ps[0].state;
  assert.equal(st.players.length, ps.length);
}

for (const n of [2, 3, 4]) {
  test(`1. ${n} players: everybody accepts → the new game starts at once in the same room`, async () => {
    const ps = await h.table(n, 1);
    const code = ps[0].code, dealer0 = ps[0].state.dealer;
    await finish(ps);
    const info = last(ps[0], "rematchUpdate");
    assert.equal(info.players.length, n);
    assert.ok(info.players.every((x) => x.status === "waiting"));
    assert.ok(info.endsInMs > MS - 500 && info.endsInMs <= MS, "the server's countdown");
    assert.equal(info.minChips, T1.macung);
    const res = await accept(ps.slice(0, -1));
    res.forEach((r) => assert.equal(r.ok, true));
    await until(() => statusOf(ps.at(-1), ps[0]) === "accepted");
    assert.equal(ps[0].state.roundNum, 1, "not before everybody accepted");
    const t0 = Date.now();
    await accept(ps.slice(-1));
    await dealt(ps, 2);
    assert.ok(Date.now() - t0 < MS, "started without waiting for the time");
    assert.equal(ps[0].state.code, code);
    assert.equal(ps[0].state.tableId, 1);
    assert.notEqual(ps[0].state.dealer, dealer0, "the deal passes on as before");
    assert.deepEqual(Object.values(ps[0].state.scores).reduce((a, b) => a + b, 0), 0, "table scores kept (sum 0)");
  });
}

test("2. several rematches in a row: one payment per game, chips conserved, never a double start", async () => {
  const ps = await h.table(3, 1);
  const t0 = sum(ps);
  for (let g = 1; g <= 5; g++) {
    await finish(ps);
    // double clicks and the old event name together
    ps.forEach((p) => { p.s.emit("newRound", { code: p.code }); p.s.emit("rematchAccept", { code: p.code }); });
    await dealt(ps, g + 1);
    await wait(150);
    assert.equal(ps[0].state.roundNum, g + 1, "started once");
  }
  await wait(300);
  assert.equal(applies(ps).length, 5, "the winner paid once per game");
  assert.equal(sum(ps), t0, "no chips created or lost");
  assert.equal(h.reports().filter((r) => r.cat === "chips.double").length, 0);
});

test("3. somebody doesn't answer: when the time is over the others go on; they leave the table", async () => {
  const ps = await h.table(3, 1);
  await finish(ps);
  const [a, b, silent] = ps;
  await accept([a, b]);
  await until(() => silent.saw("gameEnded").length === 1, MS + 2000);
  assert.match(silent.saw("gameEnded")[0].data.message, /Koha mbaroi/);
  await dealt([a, b], 2);
  assert.equal(statusOf(a, silent), "left", "shown as left before the new game");
  const r = await silent.emit("rejoinRoom", { code: silent.code, token: silent.token, accessToken: "t-" + silent.name });
  assert.ok(r.error, "the seat is not kept");
});

test("4. Largohu: shown as left, the others start at once", async () => {
  const ps = await h.table(3, 1);
  await finish(ps);
  const [a, b, L] = ps;
  await accept([a]);
  L.leave();
  await until(() => statusOf(a, L) === "left");
  await accept([b]);
  await dealt([a, b], 2);
});

test("5. the room creator leaves → the role passes on; the others play on", async () => {
  const ps = await h.table(3, 1);
  const host = ps[0];
  assert.equal(host.room.host, host.seat);
  await finish(ps);
  const others = ps.slice(1);
  host.leave();
  await until(() => others[0].room.host !== host.seat);
  const newHost = others[0].room.host;
  assert.ok(others.some((p) => p.seat === newHost), "the role went to a player still at the table");
  assert.equal(last(others[0], "rematchUpdate").host, newHost);
  await accept(others);
  await dealt(others, 2);
});

test("6. alone after the others left: waits for new players with the same code, then plays", async () => {
  const ps = await h.table(2, 1);
  await finish(ps);
  const [A, B] = ps;
  await accept([A]);
  B.leave();
  await until(() => A.saw("rematchAlone").length === 1);
  assert.equal(A.room.started, false);
  assert.equal(A.room.host, A.seat);
  assert.equal(A.room.code, A.code);
  const q = await h.join(A.code);
  assert.equal(q.pending, false, "a new player sits down like in a waiting room");
  const balA = h.balanceOf(A);
  A.s.emit("startGame", { code: A.code });
  // a new game number: the money ids of the next game never repeat
  await until(() => [A, q].every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(A.state.dealer, A.seat, "the host deals the first game");
  // that game is paid once, with new money ids
  await finish([A, q]);
  await wait(200);
  assert.equal(h.balanceOf(A) - balA === T1.kent || balA - h.balanceOf(A) === T1.kent, true);
});

test("7. alone when the time is over (nobody else accepted)", async () => {
  const ps = await h.table(3, 1);
  await finish(ps);
  const [A, x, y] = ps;
  await accept([A]);
  await until(() => A.saw("rematchAlone").length === 1, MS + 2000);
  await until(() => x.saw("gameEnded").length === 1 && y.saw("gameEnded").length === 1);
  assert.equal(A.room.players.length, 1);
});

test("8. not enough chips: can't accept (told why); the others go on without them", async () => {
  // table 1: one more game needs €2.00 (Maçung). The poor one loses the first game.
  const ps = await h.table(3, 1, { balances: [10000, 10000, 250] });
  const poor = ps[2];
  let d = bySeat(ps, ps[0].state.current);
  if (d === poor) { await finish(ps); await accept(ps); await dealt(ps, 2); d = bySeat(ps, ps[0].state.current); }
  if (d === poor) throw new Error("test setup: poor player deals twice");
  await finish(ps);
  assert.ok(h.balanceOf(poor) < T1.macung, `balance ${h.balanceOf(poor)}`);
  const [r] = await accept([poor]);
  assert.equal(r.error, "NO_CHIPS");
  assert.equal(r.need, T1.macung);
  assert.equal(r.balance, h.balanceOf(poor));
  assert.equal(statusOf(ps[0], poor), "waiting");
  const rich = ps.filter((p) => p !== poor);
  const rn = ps[0].state.roundNum;
  await accept(rich);
  await until(() => poor.saw("gameEnded").length === 1, MS + 2000);
  await dealt(rich, rn + 1);
});

test("9. the balance can't be read now: no start on an old balance → try again, then plays", async () => {
  const ps = await h.table(2, 1);
  await finish(ps);
  h.balanceDown = 503;
  const res = await accept(ps);
  res.forEach((r) => assert.equal(r.error, "CHIPS_UNAVAILABLE", "an unread balance never starts a game"));
  assert.equal(ps[0].state.roundNum, 1);
  h.balanceDown = null;
  const again = await accept(ps);
  again.forEach((r) => assert.equal(r.ok, true, "read again → accepted"));
  await dealt(ps, 2);
});

test("10. lost connection while waiting: shown offline, back in time → accepts and plays", async () => {
  const ps = await h.table(3, 1);
  await finish(ps);
  const [a, b, c] = ps;
  c.drop();
  await until(() => last(a, "rematchUpdate").players.find((x) => x.seat === c.seat).offline === true);
  await accept([a, b]);
  await wait(200);
  assert.equal(a.state.roundNum, 1, "waits for the one who is away (still in time)");
  await c.back();
  await until(() => c.saw("rematchUpdate").length > 0 && last(c, "rematchUpdate").players.find((x) => x.seat === c.seat).offline === false);
  await accept([c]);
  await dealt(ps, 2);
});

test("11. page refreshed while waiting: the result, the list and the time left come again; payments not repeated", async () => {
  const ps = await h.table(2, 1);
  await finish(ps);
  const [a, b] = ps;
  await accept([a]);
  const n = applies(ps).length;
  await wait(400);
  await b.refresh();
  await until(() => b.saw("roundResult").length === 1);
  await until(() => last(b, "rematchUpdate")?.players.find((x) => x.seat === a.seat).status === "accepted");
  assert.ok(last(b, "rematchUpdate").endsInMs < MS - 300, "the time keeps running on the server");
  await accept([b]);
  await dealt(ps, 2);
  assert.equal(applies(ps).length, n, "a refresh moves no money");
});

test("12. a player who joined during the game is in the list and plays the rematch", async () => {
  const ps = await h.table(2, 1);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  await finish(ps);
  await until(() => last(ps[0], "rematchUpdate").players.some((x) => x.seat === q.seat && x.status === "accepted" && x.joined));
  await accept(ps);
  await dealt([...ps, q], 2);
});

test("13. nobody answers: everybody leaves the table, the room is gone", async () => {
  const ps = await h.table(2, 1);
  await finish(ps);
  await until(() => ps.every((p) => p.saw("gameEnded").length === 1), MS + 2000);
  await until(() => h.roomDeleted(ps[0].code));
});
