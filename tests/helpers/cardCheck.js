// Pika 07: the 106 cards of one game, checked from what the players can see.
// Every hand (each player's own "yourHand"), the discard pile and the deck
// count together must be the 106 physical cards: each id once, none missing,
// none made up. playerDiscards is only the picture of who threw what: every
// card in it must still be in the discard pile (no visual copy of a card that
// is in a hand or back in the deck), and it is never counted a second time.
const SUITS = ["♠", "♥", "♦", "♣"];
const VALUES = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const ALL_IDS = new Set();
for (let c = 0; c < 2; c++) {
  for (const s of SUITS) for (const v of VALUES) ALL_IDS.add(`${v}${s}_${c}`);
  ALL_IDS.add(`JK_${c}`);
}

// ps: the players still in the room (sockets); out: cards that left the game
// with a player who left mid-round. Returns a list of problems (empty = all fine).
function checkCards(ps, { out = 0 } = {}) {
  const errs = [];
  const st = ps[0].state;
  const seen = new Map();
  const add = (c, where) => {
    if (!c || !ALL_IDS.has(c.id)) errs.push(`unknown card ${c && c.id} in ${where}`);
    else if (c.isJoker !== c.id.startsWith("JK_")) errs.push(`joker flag wrong on ${c.id}`);
    if (seen.has(c.id)) errs.push(`card ${c.id} twice: ${seen.get(c.id)} and ${where}`);
    seen.set(c.id, where);
  };
  for (const p of ps) {
    const info = st.players.find((x) => x.seat === p.seat);
    if (!info) continue; // waiting for the next round
    if (p.hand.length !== info.cardCount) errs.push(`${p.name}: ${p.hand.length} cards on hand, server says ${info.cardCount}`);
    p.hand.forEach((c) => add(c, `hand of ${p.name}`));
  }
  st.discard.forEach((c) => add(c, "discard"));
  const counted = seen.size + st.deckCount + out;
  if (counted !== 106) errs.push(`${counted} cards counted (hands ${seen.size - st.discard.length}, discard ${st.discard.length}, deck ${st.deckCount}, out ${out})`);
  if (st.discard.some((c) => c.isJoker)) errs.push("a Joker is on the discard pile");
  const inDiscard = new Set(st.discard.map((c) => c.id));
  for (const [seat, pile] of Object.entries(st.playerDiscards)) {
    for (const c of pile) if (!inDiscard.has(c.id)) errs.push(`visual copy: ${c.id} still shown at seat ${seat} but it is not on the discard pile (${seen.get(c.id) || "deck"})`);
  }
  // everyone sees the same table
  const view = (s) => JSON.stringify([s.current, s.phase, s.deckCount, s.discard.map((c) => c.id), s.playerDiscards]);
  for (const p of ps.slice(1)) if (p.state && view(p.state) !== view(st)) errs.push(`${p.name} sees a different table`);
  return errs;
}

// Hand sizes by the 14/15 rule: the player in the discard phase has 15,
// everyone else 14 (a surrendered player keeps 14)
function checkSizes(ps) {
  const st = ps[0].state, errs = [];
  for (const x of st.players) {
    const want = x.seat === st.current && st.phase === "discard" ? 15 : 14;
    if (x.cardCount !== want) errs.push(`seat ${x.seat} has ${x.cardCount} cards, expected ${want} (${st.phase}, turn ${st.current})`);
  }
  return errs;
}

module.exports = { ALL_IDS, checkCards, checkSizes };
