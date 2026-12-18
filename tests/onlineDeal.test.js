// Shpërndarja online: the server still deals every card at once (same cards,
// same order, same turn); it only tells the pages how long the shared deal
// animation lasts (deal: {n, introMs, elapsedMs}) and lets the first turn start
// after it. Each connection gets only its own hand.
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, wait, until, bySeat, cur, surrenderAll } = require("./helpers/harness");

const TURN = 800, OFF = 600;
const h = harness({ TURN_TIMEOUT_MS: String(TURN), OFFLINE_TURN_MS: String(OFF), RECONNECT_GRACE_MS: "60000" });
test.before(() => h.start());
test.after(() => h.stop());
test.afterEach(() => h.sockets.forEach((s) => s.close()));

const introFor = (n) => (n * 14 + 1) * 120 + 600;

// a table where the start is timed (h.table waits for the cards itself)
async function timedTable(n) {
  const t0 = Date.now();
  const ps = await h.table(n);
  return { ps, t0 };
}

for (const n of [2, 3, 4]) {
  test(`${n} players: deal info on the first state, own hand only, all cards different`, async () => {
    const { ps } = await timedTable(n);
    const st = ps[0].state;
    assert.ok(st.deal, "deal info sent");
    assert.equal(typeof st.deal.n, "string");
    assert.equal(st.deal.introMs, introFor(n));
    assert.ok(st.deal.elapsedMs >= 0 && st.deal.elapsedMs < 1000, `elapsed ${st.deal.elapsedMs}`);
    // every page gets the same deal
    for (const p of ps) assert.equal(p.state.deal.n, st.deal.n);
    // the turn and the cards: unchanged rules (dealer 15 and discards first)
    assert.equal(st.phase, "discard");
    assert.equal(st.current, st.dealer);
    const all = new Set();
    for (const p of ps) {
      assert.equal(p.hand.length, p.seat === st.dealer ? 15 : 14);
      // each connection received hands only for itself: one yourHand, its own cards
      const hands = p.saw("yourHand");
      assert.equal(hands.length, 1, "one hand message");
      for (const c of p.hand) { assert.ok(!all.has(c.id), "card twice"); all.add(c.id); }
      // the public state carries counts, never cards of a player
      for (const sp of p.state.players) assert.deepEqual(Object.keys(sp).sort(), ["cardCount", "name", "seat"]);
    }
    assert.equal(all.size, n * 14 + 1);
    assert.equal(all.size + st.deckCount, 106);
  });
}

test("the first turn starts after the shared deal time (silent dealer → auto move after intro + turn time)", async () => {
  const { ps, t0 } = await timedTable(2);
  const dealer = bySeat(ps, ps[0].state.dealer);
  const other = ps.find((p) => p !== dealer);
  const intro = other.state.deal.introMs;
  // nobody moves: the server moves for the dealer, but not before intro + TURN
  await until(() => other.state.discard.length === 1, intro + TURN + 3000);
  const took = Date.now() - t0;
  assert.ok(took >= intro + TURN - 50, `auto move after ${took} ms (intro ${intro} + ${TURN})`);
  assert.equal(other.state.deal, null, "no deal info once the game moved");
});

test("a page that refreshes / reconnects during the deal: same deal, more time passed, the timer is not extended", async () => {
  const { ps, t0 } = await timedTable(2);
  const dealer = bySeat(ps, ps[0].state.dealer);
  const other = ps.find((p) => p !== dealer);
  const { n, introMs } = other.state.deal;
  await wait(1000);
  // the dealer refreshes: the same deal, about 1 s later
  await dealer.refresh();
  await until(() => dealer.state && dealer.hand.length === 15);
  assert.equal(dealer.state.deal.n, n);
  assert.ok(dealer.state.deal.elapsedMs >= 900, `elapsed ${dealer.state.deal.elapsedMs}`);
  assert.ok(dealer.state.deal.elapsedMs < introMs);
  // the same 15 cards
  assert.equal(new Set(dealer.hand.map((c) => c.id)).size, 15);
  // the turn time still counts from the deal (not from the refresh)
  await until(() => other.state.discard.length === 1, introMs + TURN + 3000);
  const took = Date.now() - t0;
  assert.ok(took >= introMs + TURN - 50 && took < introMs + TURN + 1000 + 600, `auto move after ${took} ms`);
});

test("an older page that discards at once during the deal is accepted; the deal info stops", async () => {
  const { ps } = await timedTable(3);
  const dealer = bySeat(ps, ps[0].state.dealer);
  const c = dealer.hand.find((x) => !x.isJoker);
  dealer.s.emit("discardCard", { code: dealer.code, cardId: c.id });
  await until(() => ps.every((p) => p.state.discard.length === 1));
  for (const p of ps) assert.equal(p.state.deal, null);
  // the next player has a normal turn time (no extra deal time)
  const next = cur(ps);
  const t = Date.now();
  await until(() => ps[0].state.current !== next.seat, TURN + 3000);
  assert.ok(Date.now() - t < TURN + 600, "next turn without the deal time");
});

test("a new round: a new deal id, the dealer moves on, the waiting player is dealt in", async () => {
  const { ps } = await timedTable(2);
  const first = ps[0].state.deal.n;
  const dealer1 = ps[0].state.dealer;
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  // end the round: the dealer discards, the other surrenders
  const d = bySeat(ps, dealer1);
  d.s.emit("discardCard", { code: d.code, cardId: d.hand.find((x) => !x.isJoker).id });
  await until(() => ps[0].state.discard.length === 1);
  const keep = d;
  await surrenderAll(ps, keep);
  await until(() => keep.saw("gameFinished").length === 1);
  [...ps, q].forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => [...ps, q].every((p) => p.state && p.state.roundNum === 2 && p.hand.length >= 14), 6000);
  const st = q.state;
  assert.ok(st.deal && st.deal.n !== first, "a new deal");
  assert.equal(st.deal.introMs, introFor(3));
  assert.notEqual(st.dealer, dealer1, "the dealer moved on");
  assert.equal(st.players.length, 3);
  for (const p of [...ps, q]) assert.equal(p.state.deal.n, st.deal.n);
});
