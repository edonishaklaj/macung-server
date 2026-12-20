// Pika 05: lojtarët që hyjnë kur loja ka filluar dhe presin raundin tjetër (pending).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, bySeat, cur, move, surrenderAll } = require("./helpers/harness");

// any 15-card hand counts as Kent/Maçung here (situations 9, 10, 12); the real
// hand checks have their own tests
const h = harness({}, { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
test.before(() => h.start());
test.after(() => h.stop());
test.afterEach(() => h.sockets.forEach((s) => s.close()));

const next = (s, seats) => { for (let i = 1; i <= 4; i++) { const x = (s + 4 - i) % 4; if (seats.includes(x)) return x; } };
const sameIds = (a, b) => JSON.stringify(a.map((c) => c.id).sort()) === JSON.stringify(b.map((c) => c.id).sort());
// The current player closes the round with Kent or Maçung (draws first if needed)
async function win(p, type = "kent") {
  if (p.state.phase === "draw") { p.s.emit("drawDeck", { code: p.code }); await until(() => p.state.phase === "discard" && p.hand.length === 15); }
  p.s.emit("finishGame", { code: p.code, type });
  await until(() => p.saw("gameFinished").length === 1);
  await wait(250);
}
// Pending player sees nothing private and can't change the round
async function cannotPlay(q, viewer) {
  const st = JSON.stringify(viewer.state);
  for (const ev of ["drawDeck", "drawDiscard", "surrender"]) q.s.emit(ev, { code: q.code });
  q.s.emit("discardCard", { code: q.code, cardIdx: 0 });
  q.s.emit("finishGame", { code: q.code, type: "macung" });
  q.s.emit("startGame", { code: q.code });
  await wait(250);
  assert.equal(JSON.stringify(viewer.state), st, "a waiting player changed the round");
  assert.equal(q.saw("yourHand").length, 0, "a waiting player got cards");
  for (const e of q.saw("gameUpdate")) {
    assert.ok(!e.data.players.some((x) => x.seat === q.seat), "waiting player shown in the round");
    assert.ok(!e.data.players.some((x) => "hand" in x), "private cards in the public state");
  }
}
// Next round: everybody seated votes, then checks the deal
async function nextRound(ps) {
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state && p.state.roundNum === 2 && p.hand.length >= 14));
  const st = ps[0].state;
  for (const p of ps) {
    assert.equal(p.hand.length, p.seat === st.dealer ? 15 : 14, `${p.name}: wrong number of cards`);
    assert.deepEqual(p.state.players, st.players, "players see different tables");
  }
  assert.equal(new Set(st.players.map((x) => x.seat)).size, st.players.length, "two players on one seat");
  return st;
}

test("1. joins while the round runs → waits: told so, no cards, can't play, the others are told", async () => {
  const ps = await h.table(2);
  await move(ps);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  await until(() => q.saw("waitingForRound").length === 1);
  await until(() => ps.every((p) => p.room.pending.some((x) => x.name === q.name)));
  await cannotPlay(q, ps[0]);
  await move(ps);                                     // the round goes on as before
  await cannotPlay(q, ps[0]);
  close([...ps, q]);
});

test("2. two join at the same moment → two different seats, both wait; a fifth is refused", async () => {
  const ps = await h.table(2);
  const [q1, q2] = await Promise.all([h.join(ps[0].code), h.join(ps[0].code)]);
  assert.ok(q1.pending && q2.pending);
  assert.notEqual(q1.seat, q2.seat);
  assert.ok(![...ps.map((p) => p.seat)].includes(q1.seat) && !ps.map((p) => p.seat).includes(q2.seat));
  const q3 = h.player("X");
  const r = await q3.emit("joinRoom", { playerName: "X", code: ps[0].code, accessToken: "t-x" + Date.now() });
  assert.ok(r.error, "5th player let in");
  await until(() => ps[0].room.pending.length === 2);
  assert.equal(ps[0].room.players.length + ps[0].room.pending.length, 4);
  close([...ps, q1, q2, q3]);
});

test("3. the waiting player leaves before the round ends → gone, nothing paid, next round without them", async () => {
  const ps = await h.table(2);
  await move(ps);
  const q = await h.join(ps[0].code);
  const bq = h.balanceOf(q);
  q.leave();
  await until(() => ps[0].saw("playerLeft").some((e) => e.data.name === q.name));
  await until(() => ps[0].room.pending.length === 0);
  await win(cur(ps));
  assert.equal(h.balanceOf(q), bq);
  const st = await nextRound(ps);
  assert.equal(st.players.length, 2);
  close(ps);
});

test("5. the waiting player switches to WhatsApp (connection closes, comes back by itself)", async () => {
  const ps = await h.table(2);
  const q = await h.join(ps[0].code);
  q.rejoinRes = null;
  q.s.io.engine.close();
  await until(() => q.rejoinRes);
  assert.equal(q.rejoinRes.pending, true);
  assert.equal(q.rejoinRes.seat, q.seat);
  await until(() => ps[0].room.pending.length === 1);
  close([...ps, q]);
});

test("6. an active player leaves while someone waits → round goes on, the waiting player joins next round", async () => {
  const ps = await h.table(3);
  await move(ps);
  const q = await h.join(ps[0].code);
  const L = ps.find((p) => p !== cur(ps));
  const rest = ps.filter((p) => p !== L);
  L.leave();
  await until(() => rest[0].room.players.length === 2);
  assert.equal(rest[0].room.pending.length, 1);
  const bq = h.balanceOf(q);
  await win(cur(rest));
  assert.equal(h.balanceOf(q), bq);
  await nextRound([...rest, q]);
  close([...ps, q]);
});

test("7. one active player and one waiting → the round ends, both play the next round", async () => {
  const ps = await h.table(2);
  await move(ps);
  const q = await h.join(ps[0].code);
  const L = cur(ps), W = ps.find((p) => p !== L);
  L.leave();
  await until(() => W.saw("gameFinished").length === 1);
  assert.equal(q.saw("gameEnded").length, 0);
  // the waiting player can't vote; the active player's vote starts the round
  q.s.emit("newRound", { code: q.code });
  await wait(200);
  assert.equal(W.state.roundNum, 1);
  const oldDealer = W.state.dealer;
  const st = await nextRound([W, q]);
  // dealer: the seat after the old dealer in turn order (0→3→2→1), among W and q
  assert.equal(st.dealer, next(oldDealer, [W.seat, q.seat]));
  close([...ps, q]);
});

test("8. all active players leave while someone waits → the waiting player stays alone in the room (Pika 48), pays nothing", async () => {
  const ps = await h.table(2);
  await move(ps);
  const q = await h.join(ps[0].code);
  const bq = h.balanceOf(q), t0 = h.total();
  ps.forEach((p) => p.leave());
  // Pika 48: alone → may wait for new players with the same code, or go to the lobby
  await until(() => q.saw("rematchAlone").length === 1);
  assert.equal(q.room.started, false);
  assert.deepEqual(q.room.players.map((p) => p.seat), [q.seat]);
  assert.equal(q.room.host, q.seat);
  await wait(300);
  assert.equal(h.balanceOf(q), bq);
  assert.equal(h.total(), t0);
  q.s.disconnect();                                  // the game closes it after "gameEnded"
  await until(() => h.roomDeleted(q.code));
  close([...ps, q]);
});

for (const [n, type] of [["9", "kent"], ["10", "macung"]]) {
  test(`${n}. the round ends with ${type} while someone waits → waiting player not paid, dealt in next round`, async () => {
    const ps = await h.table(3);
    await move(ps);
    const q = await h.join(ps[0].code);
    const bq = h.balanceOf(q), t0 = h.total();
    const W = cur(ps);
    await win(W, type);
    const fin = ps[0].saw("gameFinished")[0].data;
    assert.equal(fin.type, type);
    assert.ok(!(String(q.seat) in fin.payments), "waiting player in the payments");
    assert.equal(h.balanceOf(q), bq);
    assert.equal(h.total(), t0);
    await until(() => q.saw("gameFinished").length === 1);   // sees the result too
    const st = await nextRound([...ps, q]);
    assert.equal(st.players.length, 4);
    close([...ps, q]);
  });
}

test("11. the round ends by surrender while someone waits → fees go to the winner only", async () => {
  const ps = await h.table(3);
  await move(ps);
  const q = await h.join(ps[0].code);
  const all = ps.map((p) => p.seat);
  const keep = bySeat(ps, next(next(cur(ps).seat, all), all));
  const bq = h.balanceOf(q), bk = h.balanceOf(keep), t0 = h.total();
  await surrenderAll(ps, keep);
  await until(() => keep.saw("gameFinished").length === 1);
  await wait(300);
  assert.equal(h.balanceOf(q), bq);
  assert.equal(h.balanceOf(keep), bk + 2 * 50);
  assert.equal(h.total(), t0);
  await nextRound([...ps, q]);
  close([...ps, q]);
});

test("12. joins at the very moment the round ends → waits, dealt in the next round", async () => {
  const ps = await h.table(2);
  await move(ps);
  const W = cur(ps);
  W.s.emit("drawDeck", { code: W.code });
  await until(() => W.hand.length === 15);
  W.s.emit("finishGame", { code: W.code, type: "kent" });
  const q = await h.join(ps[0].code);                // same moment
  assert.equal(q.pending, true);
  await until(() => W.saw("gameFinished").length === 1);
  await nextRound([...ps, q]);
  close([...ps, q]);
});

test("13. joins during the countdown to the next round → waits, can't vote, dealt in", async () => {
  const ps = await h.table(2);
  await move(ps);
  await win(cur(ps));
  ps[0].s.emit("newRound", { code: ps[0].code });   // countdown running, 1 of 2 ready
  await until(() => ps[0].saw("readyUpdate").at(-1)?.data.ready === 1);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  const res = await q.emit("newRound", { code: q.code });
  assert.ok(res.error, "a waiting player can't answer");
  await wait(200);
  assert.equal(ps[0].saw("readyUpdate").at(-1).data.ready, 1, "the waiting player's vote counted");
  assert.equal(ps[0].state.roundNum, 1);
  await nextRound([...ps, q]);
  close([...ps, q]);
});

test("14. table full counting the waiting players → nobody else gets in", async () => {
  const ps = await h.table(3);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  const x = h.player("X");
  const r = await x.emit("joinRoom", { playerName: "X", code: ps[0].code, accessToken: "t-x2" });
  assert.match(r.error, /plotë/);
  close([...ps, q, x]);
});

test("15. the same player tries to join twice → refused (same account, and same connection)", async () => {
  const ps = await h.table(2);
  const q = await h.join(ps[0].code);
  // same account from another tab
  const tab2 = h.player(q.name);
  const r1 = await tab2.emit("joinRoom", { playerName: q.name, code: ps[0].code, accessToken: "t-" + q.name });
  assert.ok(r1.error);
  // same connection, second click
  const r2 = await q.emit("joinRoom", { playerName: q.name, code: ps[0].code, accessToken: "t-" + q.name });
  assert.ok(r2.error);
  await until(() => ps[0].room.pending.length === 1);
  assert.equal(ps[0].room.players.length + ps[0].room.pending.length, 3);
  close([...ps, q, tab2]);
});

test("waiting player who joined on the seat of a player who just left is not charged for that player", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = ps.find((p) => p !== cur(ps));
  const rest = ps.filter((p) => p !== L);
  L.leave();
  await until(() => rest[0].room.players.length === 2);
  const q = await h.join(ps[0].code);
  const bq = h.balanceOf(q), bl = h.balanceOf(L);
  await win(cur(rest));
  assert.equal(h.balanceOf(q), bq, "waiting player charged");
  assert.equal(h.balanceOf(L), bl - 100, "the leaver pays (B6)");
  close([...ps, q]);
});

function close(ps) { ps.forEach((p) => p.s.close()); }
