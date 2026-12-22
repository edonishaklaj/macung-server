// The hand «Joker 2♦ Joker + three fours» closed on the real server (child
// process, fake database): always Kënt, paid once at the Kënt price, with the
// right cards in the history. The deal is the server's own, from a fixed deck.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, until, wait } = require("./helpers/harness");

const HAND = ["JK_0", "2♦_0", "JK_1", ...["6", "9", "K"].flatMap((v) => ["♠", "♥", "♦", "♣"].map((s) => `${v}${s}_0`))];
const KENT = 100, START = 10000; // table 1
const nodeArgs = ["--require", path.join(__dirname, "helpers", "fixedDeck.js")];
const h = harness({ GAME_HISTORY: "1", CHIPS_IDEMPOTENT: "1", FIXED_DECK: HAND.join(",") }, { nodeArgs });
test.before(() => h.start());
test.after(() => h.stop());
const calls = (fn) => h.rpc.filter((x) => x.fn === fn);

async function deal() {
  h.rpc.length = 0;
  const ps = await h.table(2, 1);
  assert.deepEqual(ps[0].hand.map((c) => c.id), HAND);
  return ps;
}

test("Maçung is refused in every order and nothing is lost; then Kënt is paid once", async () => {
  const [a, b] = await deal();
  const orders = [a.hand, [...a.hand].reverse(), [...a.hand.slice(3), ...a.hand.slice(0, 3)]];
  for (const [i, localHand] of orders.entries()) {
    a.s.emit("finishGame", { code: a.code, type: "macung", localHand });
    await until(() => a.saw("finishRejected").length === i + 1);
  }
  await wait(50);
  assert.deepEqual(a.hand.map((c) => c.id), HAND, "the hand is untouched");
  assert.equal(a.state.phase, "discard");
  assert.equal(calls("debit_online_chips").length, 0);

  const localHand = a.hand.filter((c) => c.id !== "2♦_0");
  for (let i = 0; i < 3; i++) a.s.emit("finishGame", { code: a.code, type: "kent", localHand });
  await until(() => a.saw("paymentsSettled").length && b.saw("gameFinished").length);
  await until(() => calls("macung_record_game").length);
  await wait(100);
  assert.equal(a.saw("gameFinished").length, 1);
  const r = b.saw("gameFinished")[0].data;
  assert.deepEqual([r.type, r.val, r.winner], ["kent", KENT, a.seat]);
  assert.deepEqual(r.winnerHand.map((c) => c.id), localHand.map((c) => c.id));
  assert.deepEqual([h.balanceOf(a), h.balanceOf(b)], [START + KENT, START - KENT]);
  assert.deepEqual([calls("debit_online_chips").length, calls("apply_online_chips").length, calls("macung_record_game").length], [1, 1, 1]);
  const rec = calls("macung_record_game")[0].body;
  assert.equal(rec.p_win_type, "kent");
  assert.deepEqual(rec.p_details.winning_cards.map((c) => c.id), localHand.map((c) => c.id));
  assert.deepEqual(rec.p_rows.map((x) => x.chips_delta).sort((x, y) => x - y), [-KENT, KENT]);
});
