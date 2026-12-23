// Pika 03: another player dropping or coming back never changes the time of
// the player whose turn it is (same server, short turn timer).
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, wait, until, bySeat, move } = require("./helpers/harness");

const TURN = 2400;
const h = harness({ RECONNECT_GRACE_MS: "8000", OFFLINE_TURN_MS: String(TURN), TURN_TIMEOUT_MS: String(TURN) });
test.before(() => h.start());
test.after(() => h.stop());
const next = (s, seats) => { for (let i = 1; i <= 4; i++) { const x = (s + 4 - i) % 4; if (seats.includes(x)) return x; } };

// A restarted timer would end HALF ms late; a slow computer is late too, but by much less
const HALF = TURN / 2;
test("a drop and a rejoin of other players leave the current turn's timer alone", async () => {
  const ps = await h.table(3);
  const all = ps.map((p) => p.seat);
  await move(ps);                                     // dealer discards → turn of c1
  const c1 = bySeat(ps, ps[0].state.current);
  const c2 = bySeat(ps, next(c1.seat, all));
  const a = bySeat(ps, next(c2.seat, all));           // drops; its turn comes last
  // c1 stays silent: the server moves for it after TURN
  let t0 = Date.now();
  await wait(HALF);
  a.drop();                                           // must not restart c1's time
  await until(() => c2.state.current !== c1.seat, TURN + 2000);
  let took = Date.now() - t0;
  assert.ok(took < TURN + HALF * 0.8, `c1's turn took ${took} ms (timer restarted by the drop?)`);
  // c2 stays silent, a comes back meanwhile: c2's time is not restarted
  t0 = Date.now();
  await wait(HALF);
  await a.back();
  await until(() => c1.state.current !== c2.seat, TURN + 2000);
  took = Date.now() - t0;
  assert.ok(took < TURN + HALF * 0.8, `c2's turn took ${took} ms (timer restarted by the rejoin?)`);
  ps.forEach((p) => p.s.close());
});
