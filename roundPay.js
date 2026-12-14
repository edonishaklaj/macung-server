// Korrigjimi 01: a round is paid, counted and recorded once.
const crypto = require("crypto");

// Random id of one room's life (a room code can be used again later, this
// id never): part of every money operation id. Not a secret, not the code.
function newRoomUid() {
  return crypto.randomBytes(6).toString("hex");
}

// Operation id of one money step of one round, the same on every retry:
// kind = s (surrender fee), l (loser), x (left mid-round), w (winner), t (stats)
function opId(r, roundNum, kind, seat) {
  return `${r.uid}-${roundNum}-${kind}-${seat}`;
}

// true once per round: the caller may pay it. A second call for the same round
// returns false (and nothing may be paid, counted or recorded again).
function beginSettlement(r, onDouble) {
  if (r.settledRound === r.roundNum) {
    if (onDouble) onDouble();
    return false;
  }
  r.settledRound = r.roundNum;
  return true;
}

module.exports = { newRoomUid, opId, beginSettlement };
