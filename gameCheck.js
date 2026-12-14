// Pika 09: checks of the game state after every change (broadcast) and a
// watchdog for stuck tables. Only REPORTS (monitor.js); never changes a room.
const { report, roomRef } = require("./monitor");

const DECK_SIZE = 106;

function ctxOf(r, where) {
  return { room: roomRef(r.code), round: r.roundNum, phase: r.phase, players: r.players.length, pending: r.pending.length, table: r.tableId, where };
}

// Wrong card counts, duplicated or lost cards, too many players, shared seats,
// a turn that belongs to nobody.
function checkRoom(r, where) {
  try {
    const all = [...r.players, ...r.pending];
    if (all.length > 4) report("ERROR", "game.players", "more than 4 players in a room", { ...ctxOf(r, where), got: all.length });
    const seats = all.map((p) => p.seat);
    if (new Set(seats).size !== seats.length || seats.some((s) => !(s >= 0 && s <= 3)))
      report("ERROR", "game.seats", "two players on the same seat (or an invalid seat)", { ...ctxOf(r, where), seats });
    if (!r.started || r.roundEnded) return;

    // Cards: hands + deck + discard pile (+ hands of who left this round)
    const ids = [];
    const take = (list) => { for (const c of list || []) ids.push(c && c.id); };
    r.players.forEach((p) => take(p.hand));
    (r.leavers || []).forEach((p) => { if (!r.players.includes(p)) take(p.hand); });
    take(r.deck); take(r.discard);
    const unique = new Set(ids);
    const duplicates = ids.length - unique.size;
    if (duplicates > 0) report("CRITICAL", "game.cards", "duplicated cards", { ...ctxOf(r, where), duplicates });
    // A surrendered player who then left takes their cards out of play: only
    // count missing cards when nobody like that left this round.
    const someoneGone = [...r.surrendered].some((s) => !r.players.some((p) => p.seat === s));
    if (unique.size > DECK_SIZE || (!someoneGone && unique.size < DECK_SIZE))
      report("ERROR", "game.cards", "cards missing or extra", { ...ctxOf(r, where), expected: DECK_SIZE, got: unique.size });

    // Hand sizes: the player whose turn it is holds 15 after drawing, everyone else 14
    for (const p of r.players) {
      const expected = p.seat === r.current && r.phase === "discard" ? 15 : 14;
      if (p.hand.length !== expected)
        report("ERROR", "game.hand", "wrong number of cards in a hand", { ...ctxOf(r, where), seat: p.seat, expected, got: p.hand.length });
    }
    // Discards shown in front of a player must still be on the pile
    const onPile = new Set((r.discard || []).map((c) => c.id));
    const shownWrong = Object.values(r.playerDiscards || {}).flat().filter((c) => !onPile.has(c.id)).length;
    if (shownWrong > 0) report("WARNING", "game.discards", "card shown on the table that is not on the pile", { ...ctxOf(r, where), got: shownWrong });

    // The turn must belong to a seated player who is still in the round
    if (r.players.length >= 2) {
      const cur = r.players.find((p) => p.seat === r.current);
      if (!cur || r.surrendered.has(r.current))
        report("CRITICAL", "game.turn", "no active player has the turn", { ...ctxOf(r, where), current: r.current });
    }
  } catch (e) {
    report("WARNING", "monitor.check", "game check failed: " + (e && e.message), { where });
  }
}

// Every 30 s: a running round where nothing moved for much longer than the
// turn timers, or a finished round whose 30 s next-round timer never fired.
function watchRooms(rooms, { turnMs, now = Date.now } = {}) {
  try {
    const t = now();
    for (const r of Object.values(rooms)) {
      if (r.started && !r.roundEnded && r.players.length >= 2) {
        const since = t - (r.lastMoveAt || t);
        if (since > turnMs + 30000 && r.stuckReportedAt !== r.lastMoveAt) {
          r.stuckReportedAt = r.lastMoveAt;
          report("CRITICAL", "game.stuck", "round not moving", { ...ctxOf(r, "watchdog"), ms: since, current: r.current });
        }
      }
      if (r.roundEnded && r.readyTimer) {
        if (!r.readySeenAt) r.readySeenAt = t;
        else if (t - r.readySeenAt > 60000 && !r.readyReported) {
          r.readyReported = true;
          report("ERROR", "round.start", "next round did not start after the votes", ctxOf(r, "watchdog"));
        }
      } else { r.readySeenAt = 0; r.readyReported = false; }
    }
  } catch (e) {
    report("WARNING", "monitor.check", "watchdog failed: " + (e && e.message));
  }
}

module.exports = { checkRoom, watchRooms };
