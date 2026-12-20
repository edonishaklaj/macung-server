// Pika 53: history of finished online rounds — built from the confirmed
// amounts, saved once per round (refresh/reconnect add nothing), a rematch is
// a new game, Kënt/Maçung cards as shown, no private data of others.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { buildGameRecord } = require("../gameHistory");
const { harness, until, bySeat } = require("./helpers/harness");

const U = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const card = (id, value, suit) => ({ id, value, suit, isJoker: false, secret: "x" });

test("record: rows only for accounts, real amounts, participants without ids", () => {
  const r = buildGameRecord({
    gameId: "abc123-2", tableId: 3, fees: { surrender: 200, kent: 500, macung: 1000 },
    startedAt: 1_000_000, endedAt: 1_095_400, winType: "kent", winnerSeat: 0,
    winnerHand: Array.from({ length: 14 }, (_, i) => card("c" + i, "7", "♠")),
    participants: [
      { seat: 0, name: "Ana", userId: U(1), outcome: "win", delta: 700 },
      { seat: 3, name: "Bes", userId: U(2), outcome: "loss", delta: -500 },
      { seat: 2, name: "Cen", userId: U(3), outcome: "surrender", delta: -200 },
      { seat: 1, name: "Gost", userId: null, outcome: "left", delta: 0 },
    ],
  });
  assert.equal(r.p_game_id, "abc123-2");
  assert.equal(r.p_duration_s, 95);
  assert.equal(r.p_player_count, 4);
  assert.deepEqual(r.p_rows, [
    { user_id: U(1), outcome: "win", chips_delta: 700 },
    { user_id: U(2), outcome: "loss", chips_delta: -500 },
    { user_id: U(3), outcome: "surrender", chips_delta: -200 },
  ]);
  assert.equal(r.p_details.winner.name, "Ana");
  assert.equal(r.p_details.winning_cards.length, 14, "Kënt: the 14 cards shown");
  assert.ok(r.p_details.winning_cards.every((c) => !("secret" in c)), "only card faces are kept");
  assert.ok(r.p_details.participants.every((p) => !("userId" in p)), "no account ids of others");
});

test("record: surrender win has no cards; Maçung keeps 15; no accounts → nothing", () => {
  const base = { gameId: "g-1", tableId: 1, participants: [{ seat: 0, name: "A", userId: U(1), outcome: "win", delta: 50 }, { seat: 1, name: "B", userId: U(2), outcome: "surrender", delta: -50 }] };
  assert.equal(buildGameRecord({ ...base, winType: "surrender", winnerHand: [card("a", "A", "♥")] }).p_details.winning_cards.length, 0);
  const m = buildGameRecord({ ...base, winType: "macung", winnerHand: Array.from({ length: 15 }, (_, i) => card("m" + i, "9", "♦")) });
  assert.equal(m.p_details.winning_cards.length, 15);
  assert.equal(m.p_player_count, 2);
  assert.equal(buildGameRecord({ ...base, winType: "kent", participants: base.participants.map((p) => ({ ...p, userId: null })) }), null);
});

let h;
test.before(async () => {
  h = harness({ GAME_HISTORY: "1" }, { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
  await h.start();
});
test.after(() => h.stop());

const saved = () => h.rpc.filter((x) => x.fn === "macung_record_game");

test("online: refresh and reconnect after the round add nothing; the rematch is a new game", async () => {
  const ps = await h.table(3, 2);
  const dealer = bySeat(ps, ps[0].state.current);
  const before = saved().length;
  dealer.s.emit("finishGame", { code: dealer.code, type: "macung" });
  await until(() => saved().length === before + 1);
  const first = saved().at(-1).body;
  assert.equal(first.p_player_count, 3);
  assert.equal(first.p_win_type, "macung");
  assert.equal(first.p_rows.length, 3);
  // a loser refreshes, another one loses the connection and comes back
  const [a, b] = ps.filter((p) => p !== dealer);
  await a.refresh();
  b.drop(); await new Promise((r) => setTimeout(r, 300)); await b.back();
  dealer.s.emit("finishGame", { code: dealer.code, type: "macung" }); // a second tap
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(saved().filter((x) => x.body.p_game_id === first.p_game_id).length, 1, "saved once");
  // rematch: everyone votes for the next round
  const roundNum = ps[0].state.roundNum;
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps[0].state.roundNum === roundNum + 1, 6000);
  const d2 = bySeat(ps, ps[0].state.current);
  d2.s.emit("finishGame", { code: d2.code, type: "kent" });
  await until(() => saved().length === before + 2);
  const second = saved().at(-1).body;
  assert.notEqual(second.p_game_id, first.p_game_id, "rematch = new game id");
  assert.equal(second.p_win_type, "kent");
});

test("online: 2 players, the other surrenders → surrender win, fee in history", async () => {
  const ps = await h.table(2, 1);
  const dealer = bySeat(ps, ps[0].state.current);
  const other = ps.find((p) => p !== dealer);
  const c = dealer.hand.find((x) => !x.isJoker);
  dealer.s.emit("discardCard", { code: dealer.code, cardId: c.id });
  await until(() => ps[0].state.current === other.seat && ps[0].state.phase === "draw");
  const before = saved().length;
  other.s.emit("surrender", { code: other.code });
  await until(() => saved().length === before + 1);
  const rec = saved().at(-1).body;
  assert.equal(rec.p_win_type, "surrender");
  assert.equal(rec.p_player_count, 2);
  const lose = rec.p_rows.find((x) => x.outcome === "surrender");
  const win = rec.p_rows.find((x) => x.outcome === "win");
  assert.equal(lose.chips_delta, -50);
  assert.equal(win.chips_delta, 50);
  assert.deepEqual(rec.p_details.winning_cards, []);
});
