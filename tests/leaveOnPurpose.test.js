// Pika 04: një lojtar largohet qëllimisht (butoni i daljes) gjatë radhës së tij.
// Leaving on purpose (leaveRoom) frees the seat at once; losing the internet
// keeps it (Pika 02/03). The leaver still pays at the round end (B6).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, bySeat, cur, move, cardCount } = require("./helpers/harness");

const TURN = 1500;
const h = harness(
  { RECONNECT_GRACE_MS: "5000", OFFLINE_TURN_MS: String(TURN), TURN_TIMEOUT_MS: String(TURN) },
  { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] },
);
test.before(() => h.start());
test.after(() => h.stop());

const T = { surrender: 50, kent: 100 };            // table 1
const next = (s, seats) => { for (let i = 1; i <= 4; i++) { const x = (s + 4 - i) % 4; if (seats.includes(x)) return x; } };
const close = (ps) => ps.forEach((p) => p.s.close());
// close every socket of a test even when it fails, so it can't disturb the next one
test.afterEach(() => h.sockets.forEach((s) => s.close()));
// Cards in play as the table shows them after a leave: hands from the room
// list (sent when someone leaves) + deck + discard pile
const tableCards = (v) => v.room.players.reduce((a, x) => a + x.cardCount, 0) + v.state.deckCount + v.state.discard.length;
const snap = (ps) => new Map(ps.map((p) => [p, h.balanceOf(p)]));
const delta = (before, p) => h.balanceOf(p) - before.get(p);
// The turns a player saw (one entry per change of turn)
function turns(p) {
  const list = [p.state.current];
  p.s.on("gameUpdate", (d) => { if (list[list.length - 1] !== d.current) list.push(d.current); });
  return list;
}
// The current player closes with Kent (draws first if needed)
async function kent(p) {
  if (p.state.phase === "draw") { p.s.emit("drawDeck", { code: p.code }); await until(() => p.state.phase === "discard" && p.hand.length === 15); }
  p.s.emit("finishGame", { code: p.code, type: "kent" });
  await until(() => p.saw("gameFinished").length === 1);
  await wait(250);                                  // chips saved
}
// Checks shared by every "leaves on purpose" case
async function leftCleanly(leaver, others) {
  for (const o of others) {
    await until(() => o.saw("playerLeft").some((e) => e.data.name === leaver.name)).catch((e) => {
      throw new Error(e.message + "\nserver: " + h.logs.slice(-6).join(" | ") + "\nevents: " + o.events.slice(-5).map((x) => x.ev).join(","));
    });
    await until(() => o.room && !o.room.players.some((x) => x.seat === leaver.seat));
    assert.equal(o.saw("playerOffline").length, 0, "leaving on purpose is not a lost connection");
  }
  assert.equal(others[0].saw("playerLeft").length, 1, "told once");
  leaver.connect();                                  // the seat is gone: no rejoin
  await new Promise((r) => leaver.s.once("connect", r));
  assert.ok((await leaver.rejoin()).error);
  leaver.s.close();
}

test("1. leaves on own turn before drawing → turn passes once to the next player, leaver pays at the end", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  const others = ps.filter((p) => p !== L);
  const seen = turns(others[0]);
  const before = snap(ps);
  L.leave();
  await until(() => others[0].state.current === next(L.seat, all));
  await leftCleanly(L, others);
  await wait(200);
  assert.deepEqual(seen, [L.seat, next(L.seat, all)], "turn passed once");
  assert.equal(cardCount(others, others[0]), 106 - 14);
  const w = cur(others, others[0]);
  await kent(w);
  const loser = others.find((p) => p !== w);
  assert.equal(delta(before, L), -T.kent, "the leaver still pays");
  assert.equal(delta(before, loser), -T.kent);
  assert.equal(delta(before, w), 2 * T.kent);
  close(ps);
});

test("2. leaves after drawing the 15th card → the 15 cards leave with them, next player draws", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  L.s.emit("drawDeck", { code: L.code });
  await until(() => L.hand.length === 15);
  const others = ps.filter((p) => p !== L);
  L.leave();
  await until(() => others[0].state.current === next(L.seat, all) && others[0].state.phase === "draw");
  await leftCleanly(L, others);
  assert.equal(cardCount(others, others[0]), 106 - 15);
  await move(others); await move(others);
  close(ps);
});

test("3. leaves after taking the top discard → that card leaves with them, nothing doubled", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  const top = L.state.discard[L.state.discard.length - 1];
  L.s.emit("drawDiscard", { code: L.code });
  await until(() => L.hand.some((c) => c.id === top.id));
  const others = ps.filter((p) => p !== L);
  L.leave();
  await until(() => others[0].state.current === next(L.seat, all));
  await leftCleanly(L, others);
  const st = others[0].state;
  assert.ok(!st.discard.some((c) => c.id === top.id));
  assert.equal(cardCount(others, others[0]), 106 - 15);
  close(ps);
});

test("4. leaves right after discarding → the next player's turn is not touched", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps);
  const others = ps.filter((p) => p !== L);
  await move(ps);                                    // L discards → next player's turn
  const nextP = cur(others, others[0]);
  const seen = turns(others[0]);
  const t0 = Date.now();
  L.leave();
  await leftCleanly(L, others);
  // the next player stays silent: the server moves for them after their own
  // TURN, counted from their turn start, not from L leaving
  await until(() => others[0].state.current !== nextP.seat, TURN + 1500);
  assert.ok(Date.now() - t0 < TURN + 300, "next player's timer was restarted");
  assert.equal(seen.length, 2);
  close(ps);
});

test("5. leaves in the last moment of the turn → one turn change, no auto move for the leaver", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  const others = ps.filter((p) => p !== L);
  const seen = turns(others[0]);
  await wait(TURN - 80);
  L.leave();
  await until(() => others[0].state.current === next(L.seat, all));
  await wait(400);
  assert.deepEqual(seen, [L.seat, next(L.seat, all)]);
  assert.equal(cardCount(others, others[0]), 106 - 14);
  assert.equal(others[0].state.phase, "draw");
  await leftCleanly(L, others);
  close(ps);
});

test("6. leaves at the same moment as the server's auto move → turn passes once, no card lost twice", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  const others = ps.filter((p) => p !== L);
  const seen = turns(others[0]);
  await wait(TURN);                                  // the auto move fires about now
  L.leave();
  await wait(500);
  const nxt = next(L.seat, all);
  // either the auto move came first (L→nxt, L then removed) or the leave did
  assert.deepEqual(seen, [L.seat, nxt]);
  const st = others[0].state;
  const total = tableCards(others[0]);
  assert.ok(total === 106 - 14, `cards in play: ${total}`);
  assert.equal(st.current, nxt);
  await leftCleanly(L, others);
  close(ps);
});

test("7. 4 players, the one on turn leaves → the next one plays, 3 go on", async () => {
  const ps = await h.table(4);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  const others = ps.filter((p) => p !== L);
  L.leave();
  await until(() => others[0].state.current === next(L.seat, all));
  await leftCleanly(L, others);
  await move(others); await move(others); await move(others);
  assert.equal(others[0].state.players.length, 3);
  close(ps);
});

test("9. 2 players, the one on turn leaves → the other wins the round, leaver pays the Kent value", async () => {
  const ps = await h.table(2);
  await move(ps);
  const L = cur(ps), W = ps.find((p) => p !== L);
  const before = snap(ps), t0 = h.total();
  L.leave();
  await until(() => W.saw("gameEnded").length === 1);
  await wait(300);
  assert.equal(delta(before, L), -T.kent);
  assert.equal(delta(before, W), T.kent);
  assert.equal(h.total(), t0);
  close(ps);
});

test("10. the dealer leaves on the opening discard → the next player draws", async () => {
  const ps = await h.table(3);
  const D = cur(ps), all = ps.map((p) => p.seat);   // dealer: 15 cards, must discard
  assert.equal(D.hand.length, 15);
  const others = ps.filter((p) => p !== D);
  D.leave();
  await until(() => others[0].state.current === next(D.seat, all) && others[0].state.phase === "draw");
  await leftCleanly(D, others);
  await move(others); await move(others);
  assert.equal(cardCount(others, others[0]), 106 - 15);
  close(ps);
});

test("11. the host leaves on their turn → game goes on, next round is dealt correctly", async () => {
  const ps = await h.table(3);
  const host = ps[0];
  await move(ps);                                    // host (dealer) discards
  while (cur(ps) !== host) await move(ps);
  const others = ps.filter((p) => p !== host);
  host.leave();
  await leftCleanly(host, others);
  const w = cur(others, others[0]);
  await kent(w);
  await until(() => others.every((p) => p.saw("gameFinished").length === 1));
  others.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => others.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(others[0].state.players.length, 2);
  close(ps);
});

test("12. leaves while another player waits for the next round → round ends, the waiting player is dealt in", async () => {
  const ps = await h.table(2);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  await move(ps);
  const L = cur(ps), W = ps.find((p) => p !== L);
  const before = snap([...ps, q]);
  L.leave();
  await until(() => W.saw("gameFinished").length === 1);
  await wait(300);
  assert.equal(delta(before, L), -T.kent);
  assert.equal(delta(before, W), T.kent);
  assert.equal(delta(before, q), 0);
  [W, q].forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => [W, q].every((p) => p.state && p.state.roundNum === 2 && p.hand.length >= 14));
  assert.equal(W.state.players.length, 2);
  close([...ps, q]);
});

test("13. presses the exit button several times → one leave, one turn change, pays once", async () => {
  const ps = await h.table(3);
  await move(ps);
  const L = cur(ps), all = ps.map((p) => p.seat);
  const others = ps.filter((p) => p !== L);
  const seen = turns(others[0]);
  const before = snap(ps);
  for (let i = 0; i < 4; i++) L.s.emit("leaveRoom", { code: L.code });
  L.s.disconnect();
  await until(() => others[0].state.current === next(L.seat, all));
  await wait(300);
  assert.deepEqual(seen, [L.seat, next(L.seat, all)]);
  await leftCleanly(L, others);
  await kent(cur(others, others[0]));
  assert.equal(delta(before, L), -T.kent);
  close(ps);
});

test("14. leaves after surrendering → the fee is taken once and goes to the winner", async () => {
  const ps = await h.table(3);
  await move(ps);
  const S = cur(ps);
  const before = snap(ps), t0 = h.total();
  S.s.emit("surrender", { code: S.code });
  await until(() => ps[0].saw("playerSurrendered").length === 1);
  await wait(200);
  const others = ps.filter((p) => p !== S);
  S.leave();
  await leftCleanly(S, others);
  const w = cur(others, others[0]);
  await kent(w);
  const loser = others.find((p) => p !== w);
  assert.equal(delta(before, S), -T.surrender, "fee taken once");
  assert.equal(delta(before, loser), -T.kent);
  assert.equal(delta(before, w), T.kent + T.surrender);
  assert.equal(h.total(), t0);
  close(ps);
});

test("15a. someone wins with Kent and a loser leaves right after → loser pays once", async () => {
  const ps = await h.table(3);
  await move(ps);
  const W = cur(ps);
  const L = ps.find((p) => p !== W);
  const before = snap(ps), t0 = h.total();
  W.s.emit("drawDeck", { code: W.code });
  await until(() => W.hand.length === 15);
  W.s.emit("finishGame", { code: W.code, type: "kent" });
  L.leave();                                         // same moment
  await until(() => W.saw("gameFinished").length === 1);
  await wait(400);
  assert.equal(delta(before, L), -T.kent);
  assert.equal(delta(before, W), 2 * T.kent);
  assert.equal(h.total(), t0);
  close(ps);
});

test("15b. a loser leaves and someone wins with Kent at the same moment → loser pays once", async () => {
  const ps = await h.table(3);
  await move(ps);
  const W = cur(ps);
  const L = ps.find((p) => p !== W);
  const before = snap(ps), t0 = h.total();
  W.s.emit("drawDeck", { code: W.code });
  await until(() => W.hand.length === 15);
  L.leave();                                         // leave reaches the server first
  W.s.emit("finishGame", { code: W.code, type: "kent" });
  await until(() => W.saw("gameFinished").length === 1);
  await wait(400);
  assert.equal(delta(before, L), -T.kent, "leaver pays the Kent value once");
  assert.equal(delta(before, W), 2 * T.kent);
  assert.equal(h.total(), t0);
  close(ps);
});

test("on purpose vs. lost internet: exit frees the seat at once, a drop keeps it", async () => {
  const ps = await h.table(3);
  const [a, b, c] = ps;
  b.drop();
  await until(() => a.saw("playerOffline").length === 1);
  assert.equal(a.saw("playerLeft").length, 0);
  assert.equal(a.room.players.length, 3);            // b's seat is kept
  c.leave();
  await until(() => a.saw("playerLeft").length === 1);
  assert.equal(a.room.players.length, 2);            // c's seat freed at once
  assert.ok(!(await b.back()).error);                // b comes back
  close(ps);
});

test("exit button sends leaveRoom and closes at once (same moment) → always a leave, never 'lost connection'", async () => {
  for (let i = 0; i < 4; i++) {
    const ps = await h.table(3);
    await move(ps);
    const L = cur(ps);
    const others = ps.filter((p) => p !== L);
    // something else is still being sent (a ping answer, a tap): leaveRoom and
    // the close then leave in the same network frame
    L.s.emit("noop");
    L.leave();                                       // the game's own exit: emit + disconnect
    await until(() => others[0].saw("playerLeft").length + others[0].saw("playerOffline").length >= 1);
    assert.equal(others[0].saw("playerOffline").length, 0, `round ${i}: treated as a lost connection`);
    assert.equal(others[0].room.players.length, 2);
    close(ps);
  }
});
