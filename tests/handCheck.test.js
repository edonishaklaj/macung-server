// Kënt / Maçung depend only on the 15 cards: one valid arrangement gives both
// the number of melded cards and the meld of 4+ (never the order on screen).
const test = require("node:test");
const assert = require("node:assert/strict");
const { isKent, isMacung } = require("../handCheck");
const { solveMelds } = require("../meldSolver");

// "7♥ 7♥ JK" → cards with the ids of the game's own deck (7♥_0, 7♥_1, JK_0)
function hand(text) {
  const n = {};
  return text.split(" ").map((x) => {
    const c = (n[x] = (n[x] ?? -1) + 1);
    assert.ok(c < 2, "only two copies of " + x);
    return x === "JK" ? { id: `JK_${c}`, value: "★", suit: "★", isJoker: true }
      : { id: `${x}_${c}`, value: x.slice(0, -1), suit: x.slice(-1), isJoker: false };
  });
}
const type = (h) => { const k = isKent(h), m = isMacung(h); assert.ok(!(k && m)); return m ? "macung" : k ? "kent" : null; };
const perms = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
let seed = 7;
const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
const mixed = (h) => h.map((c) => [rnd(), c]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
// every order gives `want`
function always(text, want) {
  const h = hand(text);
  assert.equal(h.length, 15);
  for (const o of [h, [...h].reverse(), ...Array.from({ length: 12 }, () => mixed(h))]) assert.equal(type(o), want, o.map((c) => c.id).join(" "));
}

const TRIO = "JK 2♦ JK", FOURS = ["6♠ 6♥ 6♦ 6♣", "9♠ 9♥ 9♦ 9♣", "K♠ K♥ K♦ K♣"];

test("one card + two Jokers is no group: Kënt in all 144 orders, 2♦ stays outside", () => {
  const all = hand([TRIO, ...FOURS].join(" ")), trio = all.slice(0, 3), fours = [3, 7, 11].map((i) => all.slice(i, i + 4));
  let n = 0;
  for (const t of perms(trio)) for (const f of perms(fours)) for (let at = 0; at <= 3; at++) {
    const h = [...f.slice(0, at), t, ...f.slice(at)].flat();
    assert.equal(type(h), "kent", h.map((c) => c.id).join(" "));
    const used = new Set(solveMelds(h).melds.flatMap((m) => m.cards.map((c) => c.id)));
    assert.equal(used.has("2♦_0"), false);
    n++;
  }
  assert.equal(n, 144);
});

test("Maçung with 0, 1 and 2 Jokers, in every order", () => {
  always("3♠ 4♠ 5♠ 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ K♣ 2♥ 2♦ 2♣", "macung");
  always("3♠ 4♠ JK 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ K♣ 2♥ 2♦ 2♣", "macung");
  always("3♠ 4♠ JK 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ K♣ 2♥ 2♦ JK", "macung");
});

test("Kënt with 0 and 1 Joker; no win", () => {
  always("3♠ 4♠ 5♠ 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ 2♥ 2♦ 2♣ 7♥", "kent");
  always("3♠ 4♠ JK 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ 2♥ 2♦ 2♣ 7♥", "kent");
  always("3♠ 4♠ 5♠ 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ 2♥ 2♦ 7♣ 7♥", null);
  always("A♠ 3♠ 5♠ 7♠ 9♠ J♠ K♠ 2♥ 4♥ 6♥ 8♥ 10♥ Q♥ JK JK", null);
});

test("both copies of a card: the same value and suit twice is no group, but fits two melds", () => {
  always("7♥ 7♥ 7♠ 7♦ 7♣ 5♥ 6♥ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ K♣", "macung");
  always("7♥ 7♥ 7♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ K♣ 2♠ 2♥ 2♦ 2♣", null);
});

test("5×3 is not Maçung: the 4+ meld must be in the same arrangement", () => {
  // 15 cards only as 5×3; no 14 cards with a 4+ meld either
  always("3♣ 3♥ 3♠ 2♠ 3♠ 4♠ A♥ A♣ A♠ A♦ Q♣ K♣ A♣ A♦ A♥", null);
  // 15 only as 5×3, but another arrangement has 14 cards with a 4+ meld: a Kënt
  always("JK JK Q♣ K♣ A♣ 7♣ 7♥ 7♦ 7♠ 7♣ 8♣ 9♣ 4♦ 5♦ 4♥", "kent");
});

test("only 15 cards can win", () => {
  const h = hand("3♠ 4♠ 5♠ 6♠ 9♠ 9♥ 9♦ 9♣ K♠ K♥ K♦ K♣ 2♥ 2♦ 2♣");
  assert.equal(type(h.slice(0, 14)), null);
  assert.equal(type([]), null);
});
