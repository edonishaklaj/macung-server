// Pika 03: disa lojtarë humbin lidhjen njëkohësisht.
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, wait, until, bySeat, cur, move, surrenderAll, cardCount } = require("./helpers/harness");

const GRACE = 1500, OFFLINE_TURN = 400;
const h = harness({ RECONNECT_GRACE_MS: String(GRACE), OFFLINE_TURN_MS: String(OFFLINE_TURN) });
test.before(() => h.start());
test.after(() => h.stop());

const sortedIds = (p) => p.hand.map((c) => c.id).sort().join();
const close = (ps) => ps.forEach((p) => p.s.close());
// Everyone online sees the same table (one more move makes a fresh broadcast)
function sameState(ps) {
  const strip = (s) => JSON.stringify({ ...s });
  const first = strip(ps[0].state);
  ps.forEach((p) => assert.equal(strip(p.state), first, `${p.name} sees another table`));
}
// Clockwise next seat among the given seats (same as the server: 0→3→2→1)
const next = (s, seats) => { for (let i = 1; i <= 4; i++) { const x = (s + 4 - i) % 4; if (seats.includes(x)) return x; } };

test("1. 4 players, 2 drop together → both keep their seat and cards, game goes on", async () => {
  const ps = await table4();
  await move(ps);
  const [a, b] = ps.filter((p) => p !== cur(ps)).slice(0, 2);
  const ha = sortedIds(a), hb = sortedIds(b);
  a.drop(); b.drop();
  const on = ps.filter((p) => p !== a && p !== b);
  await until(() => on[0].saw("playerOffline").length === 2);
  await wait(100);
  await Promise.all([a.back(), b.back()]);
  assert.equal(a.rejoinRes.seat, a.seat); assert.equal(b.rejoinRes.seat, b.seat);
  await until(() => sortedIds(a) === ha && sortedIds(b) === hb);
  await move(ps); await move(ps);
  sameState(ps);
  assert.equal(cardCount(ps, ps[0]), 106);
  assert.equal(ps[0].state.players.length, 4);
  assert.equal(ps[0].saw("playerLeft").length, 0);
  close(ps);
});

test("2. 4 players, 3 drop together → the one left plays on, server moves for the others", async () => {
  const ps = await table4();
  await move(ps);
  const stay = cur(ps);
  const gone = ps.filter((p) => p !== stay);
  gone.forEach((p) => p.drop());
  await move(ps);                                    // stay plays, the 3 offline get auto moves
  await until(() => stay.state.current === stay.seat, OFFLINE_TURN * 3 + 1500);
  assert.equal(cardCount(ps, stay), 106);
  await Promise.all(gone.map((p) => p.back()));
  gone.forEach((p) => assert.equal(p.rejoinRes.seat, p.seat));
  // each offline player drew one card and threw one back: still 14 cards
  await until(() => gone.every((p) => p.hand.length === 14));
  await move(ps); await move(ps);
  sameState(ps);
  assert.equal(stay.saw("playerLeft").length, 0);
  close(ps);
});

test("3. 2 players, both drop together → room kept, both come back, game goes on", async () => {
  const ps = await h.table(2);
  await move(ps);
  const ha = sortedIds(ps[0]), hb = sortedIds(ps[1]);
  ps.forEach((p) => p.drop());
  await wait(300);
  await Promise.all(ps.map((p) => p.back()));
  ps.forEach((p) => assert.ok(!p.rejoinRes.error, "rejoin refused: " + p.rejoinRes.error));
  assert.ok(!h.roomDeleted(ps[0].code));
  await until(() => ps[0].hand.length && ps[1].hand.length);
  // the player on turn may have been auto-moved (same number of cards)
  assert.equal(cardCount(ps, ps[0]), 106);
  await move(ps); await move(ps);
  sameState(ps);
  close(ps);
});

test("4. everyone loses the internet for a moment and comes back", async () => {
  const ps = await table4();
  await move(ps);
  const before = ps.map(sortedIds);
  ps.forEach((p) => p.drop());
  await wait(250);                                   // < OFFLINE_TURN: nobody auto-moved
  await Promise.all(ps.map((p) => p.back()));
  ps.forEach((p) => assert.ok(!p.rejoinRes.error));
  await until(() => ps.every((p, i) => sortedIds(p) === before[i]));
  await move(ps); await move(ps); await move(ps);
  sameState(ps);
  assert.equal(cardCount(ps, ps[0]), 106);
  assert.equal(ps[0].state.players.length, 4);
  close(ps);
});

test("5. two drop and come back at different moments → each keeps own grace time", async () => {
  const ps = await table4();
  await move(ps);
  const [a, b] = ps.filter((p) => p !== cur(ps)).slice(0, 2);
  a.drop();
  await wait(GRACE - 600);
  b.drop();
  await wait(400);                                   // a: GRACE-200 away, b: 400
  await a.back();
  assert.ok(!a.rejoinRes.error);
  await wait(GRACE - 700);                           // b: GRACE-300 away (a would be over)
  await b.back();
  assert.ok(!b.rejoinRes.error);
  await move(ps); await move(ps);
  assert.equal(ps[0].saw("playerLeft").length, 0);
  sameState(ps);
  close(ps);
});

test("6. one comes back in time, the other doesn't → only the other leaves", async () => {
  const ps = await table4();
  await move(ps);
  const [a, b] = ps.filter((p) => p !== cur(ps)).slice(0, 2);
  a.drop(); b.drop();
  await wait(200);
  await a.back();
  assert.ok(!a.rejoinRes.error);
  const watcher = ps.find((p) => p !== a && p !== b);
  await until(() => watcher.saw("playerLeft").length === 1, GRACE + 1500);
  assert.equal(watcher.saw("playerLeft")[0].data.name, b.name);
  assert.ok((await b.back()).error);
  await until(() => watcher.room.players.length === 3);
  await move(ps); await move(ps); await move(ps);
  assert.equal(watcher.state.players.length, 3);
  assert.equal(cardCount(ps, watcher), 106 - 14);    // b's 14 cards left the game with b
  close(ps);
});

test("7. the player on turn drops together with another → turns go on in the right order", async () => {
  const ps = await table4();
  await move(ps);
  const t = cur(ps);
  const other = ps.find((p) => p !== t && p.seat !== next(t.seat, ps.map((x) => x.seat)));
  const watcher = ps.find((p) => p !== t && p !== other);
  const order = [watcher.state.current];
  const seen = (s) => { if (order[order.length - 1] !== s) order.push(s); };
  watcher.s.on("gameUpdate", (d) => seen(d.current));
  t.drop(); other.drop();
  // t is auto-moved; then online players move, other is auto-moved on its turn
  const deadline = Date.now() + 6000;
  while (order.length < 6 && Date.now() < deadline) {
    const c = cur(ps, watcher);
    if (c.s.connected && c.state.current === c.seat) await move(ps); else await wait(20);
  }
  const all = ps.map((p) => p.seat);
  for (let i = 1; i < order.length; i++) assert.equal(order[i], next(order[i - 1], all), "turn order " + order);
  assert.equal(cardCount(ps, watcher), 106);
  await Promise.all([t.back(), other.back()]);
  assert.ok(!t.rejoinRes.error && !other.rejoinRes.error);
  close(ps);
});

test("8. several drop while the round finishes → they get the result, chips move once, next round", async () => {
  const ps = await h.table(3);
  await move(ps);
  const winner = bySeat(ps, next(next(cur(ps).seat, ps.map((p) => p.seat)), ps.map((p) => p.seat)));
  const t0 = h.total();
  const before = ps.map((p) => h.balanceOf(p));
  const first = cur(ps);
  first.s.emit("surrender", { code: first.code });
  await until(() => cur(ps, winner) !== first);
  const second = cur(ps, winner);
  second.s.emit("surrender", { code: second.code });  // ends the round…
  first.drop(); second.drop();                        // …while both lose the internet
  await until(() => winner.saw("gameFinished").length === 1);
  await wait(300);
  await Promise.all([first.back(), second.back()]);
  for (const p of [first, second]) {
    await until(() => p.saw("gameFinished").length + p.saw("roundResult").length >= 1);
  }
  await wait(300);
  assert.equal(h.total(), t0);                        // nothing created or lost
  const fee = 50;                                     // table 1 surrender
  assert.equal(h.balanceOf(first), before[ps.indexOf(first)] - fee);
  assert.equal(h.balanceOf(second), before[ps.indexOf(second)] - fee);
  assert.equal(h.balanceOf(winner), before[ps.indexOf(winner)] + 2 * fee);
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(winner.state.players.length, 3);
  close(ps);
});

test("8b. everyone drops right at the round end → nobody stuck: result sent again on return", async () => {
  const ps = await h.table(2);
  await move(ps);
  const s = cur(ps);
  s.s.emit("surrender", { code: s.code });
  ps.forEach((p) => p.drop());
  await wait(300);
  await Promise.all(ps.map((p) => p.back()));
  ps.forEach((p) => assert.ok(!p.rejoinRes.error));
  for (const p of ps) await until(() => p.saw("gameFinished").length + p.saw("roundResult").length >= 1);
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  close(ps);
});

test("9. several drop between rounds and come back before the deal → all in the next round", async () => {
  const ps = await table4();
  await move(ps);
  const all = ps.map((p) => p.seat);
  const keep = bySeat(ps, next(next(next(cur(ps).seat, all), all), all));   // last in turn order
  await surrenderAll(ps, keep);                      // the other three surrender → keep wins
  await until(() => ps.every((p) => p.saw("gameFinished").length === 1));
  // the winner is paid after gameFinished: count the total once the payments are confirmed
  await until(() => keep.saw("paymentsSettled").length === 1);
  const t0 = h.total();
  const gone = ps.filter((p) => p !== keep).slice(0, 3);
  gone.forEach((p) => p.drop());
  await until(() => keep.saw("playerOffline").length === 3);
  await wait(200);
  await Promise.all(gone.map((p) => p.back()));
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(keep.state.players.length, 4);
  assert.equal(h.total(), t0);
  close(ps);
});

test("10. active, surrendered and waiting players drop together", async () => {
  const ps = await h.table(3);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  await move(ps);
  const sur = cur(ps);
  sur.s.emit("surrender", { code: sur.code });
  await until(() => ps[0].saw("playerSurrendered").length === 1);
  const active = ps.find((p) => p !== sur && p !== cur(ps));   // not on turn
  const stay = ps.find((p) => p !== sur && p !== active);
  const balSur = h.balanceOf(sur);
  [sur, active, q].forEach((p) => p.drop());
  await until(() => stay.saw("playerOffline").length === 3);
  await wait(200);
  await Promise.all([sur, active, q].map((p) => p.back()));
  assert.equal(sur.rejoinRes.seat, sur.seat);
  assert.equal(active.rejoinRes.seat, active.seat);
  assert.equal(q.rejoinRes.pending, true);
  assert.equal(h.balanceOf(sur), balSur);             // no second fee
  await move(ps);
  assert.deepEqual(stay.state.surrendered, [sur.seat]);
  assert.equal(stay.room.pending.length, 1);
  assert.equal(stay.state.players.length, 3);
  close([...ps, q]);
});

test("everyone gone for good → room deleted only after the grace time, no chips moved", async () => {
  const ps = await h.table(3);
  await move(ps);
  const t0 = h.total(), code = ps[0].code;
  ps.forEach((p) => p.drop());
  await wait(GRACE - 400);
  assert.ok(!h.roomDeleted(code), "deleted before the grace time");
  await until(() => h.roomDeleted(code), 2500);
  assert.ok((await ps[0].back()).error);
  assert.equal(h.total(), t0);
  close(ps);
});

test("everyone gone between rounds (nobody votes) → room cleaned after the grace time", async () => {
  const ps = await h.table(2);
  await move(ps);
  const s = cur(ps);
  s.s.emit("surrender", { code: s.code });
  await until(() => ps.every((p) => p.saw("gameFinished").length === 1));
  ps.forEach((p) => p.drop());
  await until(() => h.roomDeleted(ps[0].code), GRACE + 2000);
  close(ps);
});

test("2 players drop at different times; the first one's time ends while the second is still away", async () => {
  const ps = await h.table(2);
  await move(ps);
  const [a, b] = ps;
  a.drop();
  await wait(700);
  b.drop();
  await wait(GRACE - 700 + 300);                      // a's time is over, b still has ~400 ms
  assert.ok(!h.roomDeleted(a.code), "room deleted while b still had time");
  const res = await b.back();
  assert.ok(!res.error, "b refused: " + res.error);
  // b is alone: the existing rule for one player left applies (gameEnded)
  await until(() => b.saw("gameEnded").length === 1);
  close(ps);
});

async function table4() { return h.table(4); }
