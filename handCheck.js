// Kent / Maçung hand check. Same rule as the game (src/handCheck.js in
// edonishaklaj/macung), so the server accepts exactly the hands the game shows
// as winning.
//
// The result comes only from solveMelds: one valid arrangement (no card or
// Joker used twice) has to cover the cards AND hold the meld of 4+ cards. The
// order of the cards on screen and their highlight never count.
const { solveMelds } = require("./meldSolver");

const hasLong = s => s.melds.some(m => m.cards.length + m.jUsed >= 4);

// "macung" | "kent" | null
function handType(hand){
  if(!Array.isArray(hand)||hand.length!==15) return null;
  const s = solveMelds(hand);
  if(s.score<14) return null;
  // among equal scores the solver prefers an arrangement with a long meld
  if(hasLong(s)) return s.score===15 ? "macung" : "kent";
  if(s.score===14) return null;
  // All 15 only as 5×3: not Maçung, but 14 of them may still be a Kent
  // (the 15th card is thrown away, so it can't be a Joker)
  return hand.some((c, i) => {
    if(c.isJoker) return false;
    const rest = solveMelds(hand.filter((_, k) => k!==i));
    return rest.score===14 && hasLong(rest);
  }) ? "kent" : null;
}

const isMacung = hand => handType(hand)==="macung";
const isKent = hand => handType(hand)==="kent";

module.exports = { isKent, isMacung };
