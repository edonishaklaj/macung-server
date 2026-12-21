// Pika 5 (korrigjim, miratuar): enoughChips kur bilanci ndryshoi PAS
// konfirmimit të fundit dhe leximi i ri dështon → loja NUK nis me bilancin e
// vjetër; lojtari provon përsëri dhe vendos bilanci i lexuar tani.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, until, bySeat } = require("./helpers/harness");

const MS = 3000;
const h = harness({ REMATCH_MS: String(MS), RECONNECT_GRACE_MS: "5000" },
  { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
test.before(() => h.start());
test.after(() => h.stop());

const last = (p, ev) => p.saw(ev).at(-1)?.data;
async function finish(ps) {
  const d = bySeat(ps, ps[0].state.current);
  const n = new Map(ps.map((p) => [p, [p.saw("gameFinished").length, p.saw("paymentsSettled").length]]));
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  await until(() => ps.every((p) => p.saw("gameFinished").length === n.get(p)[0] + 1));
  await until(() => ps.every((p) => last(p, "rematchUpdate")?.roundNum === p.state.roundNum));
  await until(() => ps[0].saw("paymentsSettled").length === n.get(ps[0])[1] + 1);
}

test("bilanci ra nën minimumin + leximi dështon → loja nuk nis; leximi i ri vendos", async () => {
  const ps = await h.table(2, 1);   // tavolina 1: Maçung = 200 centë
  await finish(ps);
  const p = ps[1];
  const id = h.ids["t-" + p.name];
  // jashtë lojës (p.sh. blerje karte në pajisje tjetër): bilanci bie në 50
  h.balances[id] = 50;
  h.balanceDown = 503;               // leximi i ri dështon
  const [r] = await Promise.all([p.emit("rematchAccept", { code: p.code })]);
  assert.equal(r.error, "CHIPS_UNAVAILABLE", "bilanci i vjetër nuk përdoret");
  assert.equal(ps[0].state.roundNum, 1, "loja nuk nisi");
  h.balanceDown = null;              // leximi punon përsëri
  const [again] = await Promise.all([p.emit("rematchAccept", { code: p.code })]);
  assert.equal(again.error, "NO_CHIPS", "vendos bilanci real 50 < 200");
  assert.equal(again.balance, 50);
  assert.equal(ps[0].state.roundNum, 1, "asnjë lojë me bilanc të pamjaftueshëm");
});
