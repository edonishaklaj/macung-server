// Pika 53: history of finished online rounds. One record per round (game_id =
// room life id + round number: a rematch is a new round, a refresh/reconnect is
// not), one row per account that played it. Only what really happened is kept:
// chips = what really moved on that account (the confirmed amounts, the same
// that go to the stats), the winner's cards only as shown on the result screen
// (Kënt: the 14 cards without the free card when the page sent them so,
// Maçung: 15 — the page groups them like the result screen). No other player's
// hidden cards and no account ids of the other players are stored.

const OUTCOMES = new Set(["win", "loss", "surrender", "left"]);
const WIN_TYPES = new Set(["macung", "kent", "surrender"]);

function cleanCard(c) {
  if (!c || typeof c !== "object") return null;
  const out = { id: String(c.id ?? "").slice(0, 16), isJoker: !!c.isJoker };
  if (!out.isJoker) { out.value = String(c.value ?? "").slice(0, 3); out.suit = String(c.suit ?? "").slice(0, 2); }
  return out;
}

function cleanName(n) {
  return String(n ?? "").slice(0, 40) || "Lojtar";
}

// game: {gameId, tableId, fees:{surrender,kent,macung}, startedAt, endedAt,
//        winType, winnerSeat, winnerHand, participants:[{seat,name,userId,outcome,delta}]}
// Returns the body of macung_record_game, or null when no account played.
function buildGameRecord(game) {
  const winType = WIN_TYPES.has(game.winType) ? game.winType : "surrender";
  const parts = (game.participants || []).filter((p) => OUTCOMES.has(p.outcome));
  const rows = parts.filter((p) => p.userId).map((p) => ({
    user_id: p.userId, outcome: p.outcome, chips_delta: Math.round(p.delta) || 0,
  }));
  if (!rows.length) return null;
  const cards = winType === "surrender" ? [] : (game.winnerHand || []).map(cleanCard).filter(Boolean).slice(0, 15);
  const ended = game.endedAt || Date.now();
  const winner = parts.find((p) => p.seat === game.winnerSeat);
  return {
    p_game_id: String(game.gameId),
    p_played_at: new Date(ended).toISOString(),
    p_duration_s: game.startedAt ? Math.max(0, Math.round((ended - game.startedAt) / 1000)) : null,
    p_table_id: game.tableId,
    p_player_count: parts.length,
    p_win_type: winType,
    p_details: {
      fees: { surrender: game.fees?.surrender ?? null, kent: game.fees?.kent ?? null, macung: game.fees?.macung ?? null },
      winner: winner ? { seat: winner.seat, name: cleanName(winner.name) } : null,
      participants: parts.map((p) => ({ seat: p.seat, name: cleanName(p.name), outcome: p.outcome, delta: Math.round(p.delta) || 0 })),
      winning_cards: cards,
    },
    p_rows: rows,
  };
}

module.exports = { buildGameRecord };
