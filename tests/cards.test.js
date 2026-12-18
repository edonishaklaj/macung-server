// Pika 07: the cards — deck, shuffle, deal, draw, discard, the table's
// discard piles, Jokers, reshuffle and keeping every screen in sync.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const vm = require("vm");
const path = require("path");
const { harness, wait, until, bySeat } = require("./helpers/harness");
const { ALL_IDS, checkCards, checkSizes } = require("./helpers/cardCheck");

// The server's own createDeck / shuffle (read from server.js, not copied)
const src = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
const deckCode = src.slice(src.indexOf("const SUITS="), src.indexOf("// Clockwise next seat"));
const box = {};
vm.runInNewContext(deckCode + "\nthis.createDeck=createDeck;this.shuffle=shuffle;", box);

test("deck: 106 cards = 2 × 52 + 2 Jokers, every id unique, every card twice in look", () => {
  for (let i = 0; i < 200; i++) {
    const d = box.createDeck();
    assert.equal(d.length, 106);
    assert.deepEqual(new Set(d.map((c) => c.id)), ALL_IDS);
    assert.equal(d.filter((c) => c.isJoker).length, 2);
    const look = new Map();
    d.filter((c) => !c.isJoker).forEach((c) => look.set(c.value + c.suit, (look.get(c.value + c.suit) || 0) + 1));
    assert.equal(look.size, 52);
    assert.ok([...look.values()].every((n) => n === 2));
  }
});

test("shuffle: every card lands in every place equally often (no favoured seat)", () => {
  const N = 40000, pos = new Array(106).fill(0), first = new Map();
  for (let i = 0; i < N; i++) {
    const d = box.createDeck();
    pos[d.findIndex((c) => c.id === "JK_0")]++;
    first.set(d[0].id, (first.get(d[0].id) || 0) + 1);
  }
  const exp = N / 106; // ≈ 377
  // 6 standard deviations: a fair shuffle never fails this, a biased one does
  const tol = 6 * Math.sqrt(exp);
  pos.forEach((n, i) => assert.ok(Math.abs(n - exp) < tol, `Joker at place ${i}: ${n} times`));
  assert.equal(first.size, 106);
  [...first.values()].forEach((n) => assert.ok(Math.abs(n - exp) < tol));
  // a new deck is shuffled differently each time
  assert.notDeepEqual(box.createDeck().map((c) => c.id), box.createDeck().map((c) => c.id));
});

let h;
test.before(async () => {
  // DEAL_STEP_MS 0: no shared deal time before the first turn here (its 4+ s
  // would outlast the 4 s seat time of these tests; it has its own tests in onlineDeal.test.js)
  h = harness({ RECONNECT_GRACE_MS: "4000", OFFLINE_TURN_MS: "300", TURN_TIMEOUT_MS: "60000", DEAL_STEP_MS: "0" },
    { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
  await h.start();
});
test.after(() => h.stop());

// everyone has the newest table and their own hand
async function settle(ps, change = () => true, opt) {
  try { await until(() => change() && checkCards(ps, opt).length === 0); }
  catch (e) { throw new Error(`${e.message}\n${checkCards(ps, opt).join("\n")}`); }
}
const assertCards = (ps, opt) => assert.deepEqual(checkCards(ps, opt), []);
const turn = (ps) => bySeat(ps, ps[0].state.current);
async function discard(ps, card) {
  const p = turn(ps), c = card || p.hand.find((x) => !x.isJoker);
  p.s.emit("discardCard", { code: p.code, cardId: c.id });
  await settle(ps, () => ps[0].state.discard.at(-1)?.id === c.id && ps[0].state.phase === "draw").catch((e) => {
    throw new Error(`${e.message}\n${JSON.stringify({ c: c.id, top: ps[0].state.discard.at(-1)?.id, phase: ps[0].state.phase, hand: p.hand.length, deck: ps[0].state.deckCount })}`);
  });
}
async function draw(ps, from = "drawDeck", opt) {
  const p = turn(ps);
  p.s.emit(from, { code: p.code });
  await settle(ps, () => ps[0].state.phase === "discard" && p.hand.length === 15, opt).catch((e) => {
    throw new Error(`${e.message}\n${JSON.stringify({ phase: ps[0].state.phase, hand: p.hand.length, deck: ps[0].state.deckCount, discard: ps[0].state.discard.length })}`);
  });
  return p;
}
async function nextRound(ps, opt) {
  if (ps[0].state.phase === "draw") await draw(ps, "drawDeck", opt);
  const w = turn(ps), r = ps[0].state.roundNum;
  const seen = ps.map((p) => p.saw("gameFinished").length);
  w.s.emit("finishGame", { code: w.code, type: "kent" });
  await until(() => ps.every((p, i) => p.saw("gameFinished").length > seen[i]));
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await settle(ps, () => ps.every((p) => p.state.roundNum === r + 1 && p.state.phase === "discard"));
}

for (const n of [2, 3, 4]) {
  test(`deal with ${n} players: dealer 15, others 14, ${14 * n + 1} on hands + ${106 - 14 * n - 1} in the deck`, async () => {
    const ps = await h.table(n, 1);
    await settle(ps);
    assertCards(ps);
    const st = ps[0].state;
    assert.equal(st.phase, "discard");
    assert.equal(st.current, st.dealer, "the dealer starts by throwing a card");
    assert.deepEqual(checkSizes(ps), []);
    assert.equal(bySeat(ps, st.dealer).hand.length, 15);
    assert.equal(st.players.reduce((a, x) => a + x.cardCount, 0), 14 * n + 1);
    assert.equal(st.deckCount, 106 - 14 * n - 1);
    assert.equal(st.discard.length, 0);
    await discard(ps);
    assert.equal(bySeat(ps, st.dealer).hand.length, 14, "14 after the opening discard");
    assertCards(ps);
    // dealer rotation: next seat clockwise (0→3→2→1) every round
    const seats = new Set(ps.map((p) => p.seat));
    let d = st.dealer;
    for (let r = 0; r < 5; r++) {
      await nextRound(ps);
      do d = (d + 3) % 4; while (!seats.has(d));
      assert.equal(ps[0].state.dealer, d);
      assertCards(ps);
      assert.deepEqual(checkSizes(ps), []);
    }
    ps.forEach((p) => p.s.disconnect());
  });
}

test("14/15: one draw only (double click, deck + discard at once), no discard with 14, one discard only, no play out of turn", async () => {
  const ps = await h.table(3, 1);
  await settle(ps);
  const dealer = turn(ps);
  // the dealer has 15 and may not draw
  dealer.s.emit("drawDeck", { code: dealer.code });
  const other = ps.find((p) => p !== dealer);
  other.s.emit("discardCard", { code: other.code, cardId: other.hand[0].id }); // not their turn
  other.s.emit("drawDeck", { code: other.code });
  await wait(150);
  assert.equal(dealer.hand.length, 15); assert.equal(other.hand.length, 14);
  // two quick discards → one
  const [c1, c2] = dealer.hand.filter((c) => !c.isJoker);
  dealer.s.emit("discardCard", { code: dealer.code, cardId: c1.id });
  dealer.s.emit("discardCard", { code: dealer.code, cardId: c2.id });
  await settle(ps, () => ps[0].state.discard.length === 1);
  await wait(150);
  assert.equal(ps[0].state.discard.length, 1); assert.equal(dealer.hand.length, 14);
  // next player: discard with 14 cards → refused; double draw / both piles → one card
  const p = turn(ps);
  p.s.emit("discardCard", { code: p.code, cardId: p.hand.find((c) => !c.isJoker).id });
  await wait(150);
  assert.equal(p.hand.length, 14); assert.equal(ps[0].state.discard.length, 1);
  p.s.emit("drawDeck", { code: p.code });
  p.s.emit("drawDeck", { code: p.code });
  p.s.emit("drawDiscard", { code: p.code });
  await settle(ps, () => p.hand.length >= 15);
  await wait(150);
  assert.equal(p.hand.length, 15);
  assertCards(ps); assert.deepEqual(checkSizes(ps), []);
  ps.forEach((x) => x.s.disconnect());
});

test("taking the last discard: it leaves the table (no copy at the thrower's place), order stays by time, everyone sees the same", async () => {
  const ps = await h.table(4, 2);
  await settle(ps);
  await discard(ps);                 // dealer
  for (let i = 0; i < 3; i++) { await draw(ps); await discard(ps); }
  const before = ps[0].state.discard.map((c) => c.id);
  const thrower = bySeat(ps, Object.entries(ps[0].state.playerDiscards).find(([, pile]) => pile.some((c) => c.id === before.at(-1)))[0] * 1);
  const taker = await draw(ps, "drawDiscard");
  assert.ok(taker.hand.some((c) => c.id === before.at(-1)), "the taker has it");
  assert.deepEqual(ps[0].state.discard.map((c) => c.id), before.slice(0, -1), "removed from the top only, older ones keep their order");
  assert.ok(!ps[0].state.playerDiscards[thrower.seat].some((c) => c.id === before.at(-1)), "no visual copy left where it was shown");
  assertCards(ps);
  await discard(ps);
  assertCards(ps);
  ps.forEach((x) => x.s.disconnect());
});

test("deck runs out: the discard pile (except its top) is shuffled into a new deck; no card lost, doubled or still shown", async () => {
  const ps = await h.table(2, 1);
  await settle(ps);
  await discard(ps);
  let reshuffled = false, moves = 0;
  while (!reshuffled) {
    const deckBefore = ps[0].state.deckCount, top = ps[0].state.discard.at(-1).id, pile = ps[0].state.discard.length;
    await draw(ps);
    moves++;
    if (deckBefore === 0) {
      reshuffled = true;
      assert.equal(ps[0].state.deckCount, pile - 2, "old pile minus its top, minus the card just drawn");
      assert.deepEqual(ps[0].state.discard.map((c) => c.id), [top], "only the top card stays on the table");
    }
    assertCards(ps); assert.deepEqual(checkSizes(ps), []);
    await discard(ps);
    assertCards(ps);
  }
  assert.ok(moves >= 77);
  ps.forEach((x) => x.s.disconnect());
});

test("Jokers: never on the discard pile, kept by auto moves, a hand with both Jokers works", async () => {
  const ps = await h.table(2, 1);
  await settle(ps);
  // deal until the dealer holds both Jokers (the deal is random: keep dealing)
  let rounds = 0;
  while (turn(ps).hand.filter((c) => c.isJoker).length < 2 && rounds < 4000) { await nextRound(ps); rounds++; }
  const d = turn(ps);
  assert.equal(d.hand.filter((c) => c.isJoker).length, 2, `both Jokers after ${rounds} deals`);
  d.s.emit("discardCard", { code: d.code, cardId: "JK_0" });
  d.s.emit("discardCard", { code: d.code, cardId: "JK_1" });
  await wait(150);
  assert.equal(d.hand.length, 15, "a Joker cannot be thrown");
  assert.equal(ps[0].state.discard.length, 0);
  // the server's auto move (player offline) keeps both Jokers too
  d.drop();
  const o = ps.find((p) => p !== d);
  await until(() => o.state.discard.length === 1 && o.state.current !== d.seat, 3000);
  await d.back();
  await settle(ps);
  assert.equal(d.hand.filter((c) => c.isJoker).length, 2);
  assert.equal(d.hand.length, 14);
  assertCards(ps);
  ps.forEach((x) => x.s.disconnect());
});

test("internet lost with 14 and with 15 cards, back after the server played: same cards as the server, nothing lost", async () => {
  const ps = await h.table(3, 1);
  await settle(ps);
  await discard(ps);
  // with 14 (their turn to draw)
  const a = turn(ps);
  a.drop();
  await until(() => ps.find((p) => p !== a).state.current !== a.seat, 3000); // auto: draw + discard
  await a.back();
  await settle(ps);
  assert.equal(a.hand.length, 14);
  assertCards(ps);
  // with 15 (drew, then lost the connection)
  const b = await draw(ps);
  b.drop();
  await until(() => ps.find((p) => p !== b).state.current !== b.seat, 3000);
  await b.back();
  await settle(ps);
  assert.equal(b.hand.length, 14);
  assertCards(ps); assert.deepEqual(checkSizes(ps), []);
  ps.forEach((x) => x.s.disconnect());
});

test("leaving with 14 or 15 cards: the turn passes on and the leaver's cards leave the game with them (counted, not lost)", async () => {
  const ps = await h.table(4, 1);
  await settle(ps);
  await discard(ps);
  const p15 = await draw(ps);       // has 15
  let rest = ps.filter((p) => p !== p15);
  p15.leave();
  await settle(rest, () => rest[0].state.players.length === 3 && rest[0].state.phase === "draw", { out: 15 });
  assert.deepEqual(checkCards(rest, { out: 15 }), []);
  assert.deepEqual(checkSizes(rest), []);
  const p14 = rest.find((p) => p !== turn(rest));
  const rest2 = rest.filter((p) => p !== p14);
  p14.leave();
  // (the table picture is sent on the next move; the room list right away)
  await settle(rest2, () => rest2[0].room.players.length === 2, { out: 29 });
  assert.deepEqual(checkCards(rest2, { out: 29 }), []);
  // the next round is dealt from a full new deck
  await nextRound(rest2, { out: 29 });
  assert.deepEqual(checkCards(rest2), []);
  rest2.forEach((x) => x.s.disconnect());
});

test("surrender keeps the player's 14 cards; a waiting player gets cards only at the next deal", async () => {
  const ps = await h.table(3, 1);
  await settle(ps);
  await discard(ps);
  const s = turn(ps);
  s.s.emit("surrender", { code: s.code });
  await settle(ps, () => ps[0].state.surrendered.includes(s.seat));
  assert.equal(s.hand.length, 14);
  assertCards(ps);
  const q = await h.join(ps[0].code);
  await wait(150);
  assert.equal(q.hand.length, 0);
  assertCards(ps);
  const all = [...ps, q];
  await nextRound(all);
  assertCards(all); assert.deepEqual(checkSizes(all), []);
  all.forEach((x) => x.s.disconnect());
});
