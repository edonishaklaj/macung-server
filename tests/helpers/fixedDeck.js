// Test only (node --require): the first round is dealt from a chosen deck.
// FIXED_DECK = card ids that come first (the dealer's 15 cards), the rest of the
// deck follows in its own order. The server's own shuffle runs; only the random
// numbers it reads are chosen, so createDeck/shuffle/dealRound stay the real ones.
const first = (process.env.FIXED_DECK || "").split(",").filter(Boolean);
const real = Math.random;
const S = ["♠", "♥", "♦", "♣"], V = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
let queue = null;
function plan() {
  const deck = [];
  for (let c = 0; c < 2; c++) { for (const s of S) for (const v of V) deck.push(`${v}${s}_${c}`); deck.push(`JK_${c}`); }
  const want = [...first, ...deck.filter(id => !first.includes(id))], out = [];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = deck.indexOf(want[i]);
    out.push((j + 0.5) / (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return out;
}
Math.random = () => {
  if (!/at shuffle .*server\.js/.test(new Error().stack)) return real();
  if (!queue || !queue.length) queue = plan();
  return queue.shift();
};
