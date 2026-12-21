// Pika 5 (raport, pa ndryshim rregullash): enoughChips kur bilanci ndryshoi
// PAS konfirmimit të fundit dhe leximi i ri dështon. Ky test DOKUMENTON
// sjelljen aktuale; kur të miratohet zgjidhja (shih RAPORTI), ndryshohet.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, until, bySeat } = require("./helpers/harness");

const MS = 1500;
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

test("sjellja aktuale: bilanci ra nën minimumin + leximi dështon → loja nis me bilancin e vjetër", async () => {
  const ps = await h.table(2, 1);   // tavolina 1: Maçung = 200 centë
  await finish(ps);
  const p = ps[1];
  const id = h.ids["t-" + p.name];
  // jashtë lojës (p.sh. blerje karte në pajisje tjetër): bilanci bie në 50
  h.balances[id] = 50;
  h.balanceDown = 503;               // leximi i ri dështon
  const res = await Promise.all(ps.map((q) => q.emit("rematchAccept", { code: q.code })));
  h.balanceDown = null;
  // AKTUALISHT: pranohet me bilancin e konfirmuar më parë (në memorie)
  assert.equal(res[1].ok, true, "pranohet me bilancin e vjetër");
  await until(() => ps.every((q) => q.state.roundNum === 2), 5000);
  // lojtari ulet në tavolinë me 50 < 200 (minimumi i tavolinës)
  assert.ok(h.balances[id] < 200, `bilanci real ${h.balances[id]}`);
});
