const test = require("node:test");
const assert = require("node:assert/strict");
const { solveMelds } = require("../meldSolver");

let id = 0;
const h = (...s) => s.map(x => x === "JK" ? { id: id++, isJoker: true } : { id: id++, value: x.slice(0, -1), suit: x.slice(-1) });

test("joker fills a gap in a series", () => {
  assert.equal(solveMelds(h("6♣", "8♣", "9♣", "JK")).score, 4);
});
test("A high and low, but no wrap", () => {
  assert.equal(solveMelds(h("Q♥", "K♥", "A♥")).score, 3);
  assert.equal(solveMelds(h("A♥", "2♥", "3♥")).score, 3);
  assert.equal(solveMelds(h("K♥", "A♥", "2♥")).score, 0);
});
test("groups: 3-4 different suits, or 2 + joker", () => {
  assert.equal(solveMelds(h("7♥", "7♠", "7♣", "7♦")).score, 4);
  assert.equal(solveMelds(h("7♥", "7♥", "7♠")).score, 0); // same suit twice
  assert.equal(solveMelds(h("7♥", "7♠", "JK")).score, 3);
});
test("one real card + jokers is not a meld", () => {
  assert.equal(solveMelds(h("7♥", "JK", "JK")).score, 0);
});
test("finds the arrangement the old capped search missed", () => {
  const r = solveMelds(h("6♣", "Q♣", "7♥", "8♥", "JK", "7♥", "3♣", "9♠", "6♠", "8♣", "9♣", "J♥", "3♠", "JK", "3♥"));
  assert.equal(r.score, 10);
});
test("no card used twice, jokers within the hand's count", () => {
  const hand = h("3♥", "4♥", "5♥", "5♠", "5♣", "6♥", "7♥", "JK", "9♦", "10♦", "J♦", "Q♦", "K♦", "A♦", "2♣");
  const r = solveMelds(hand);
  const ids = r.melds.flatMap(m => m.cards.map(c => c.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(r.melds.reduce((a, m) => a + m.jUsed, 0) <= 1);
  assert.equal(r.score, ids.length + r.melds.reduce((a, m) => a + m.jUsed, 0));
});
test("15-card hands are solved fast", () => {
  const S = ["♥", "♦", "♣", "♠"], V = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
  const deck = [];
  for (let d = 0; d < 2; d++) { for (const s of S) for (const v of V) deck.push(v + s); deck.push("JK", "JK"); }
  const t0 = Date.now();
  for (let t = 0; t < 300; t++) solveMelds(h(...[...deck].sort(() => Math.random() - 0.5).slice(0, 15)));
  assert.ok(Date.now() - t0 < 3000);
});
