// Pika 5 (korrigjim pas kontrollit të pavarur): startRematch rikontrollon
// bilancin e TË GJITHË pjesëmarrësve (r.players + r.pending) menjëherë para
// shpërndarjes. I pamjaftueshëm ose i paverifikuar → pa karta; < 2 lojtarë →
// pa lojë; asnjë nisje apo pagesë e dyfishtë.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, bySeat } = require("./helpers/harness");

const MS = 2500;
const h = harness({ REMATCH_MS: String(MS), RECONNECT_GRACE_MS: "5000" },
  { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
test.before(() => h.start());
test.after(() => h.stop());
test.afterEach(() => { h.balanceDown = null; h.balanceDelay = 0; h.hook = null; h.sockets.forEach((s) => s.close()); });

const last = (p, ev) => p.saw(ev).at(-1)?.data;
const idOf = (p) => h.ids["t-" + p.name];
const ended = (p) => p.saw("gameEnded").length;
const pays = () => h.rpc.filter((x) => x.fn === "apply_online_chips" || x.fn === "debit_online_chips").length;
async function finish(ps) {
  const d = bySeat(ps, ps[0].state.current);
  const n = new Map(ps.map((p) => [p, [p.saw("gameFinished").length, p.saw("paymentsSettled").length]]));
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  await until(() => ps.every((p) => p.saw("gameFinished").length === n.get(p)[0] + 1));
  await until(() => ps.every((p) => last(p, "rematchUpdate")?.roundNum === p.state.roundNum));
  await until(() => ps[0].saw("paymentsSettled").length === n.get(ps[0])[1] + 1);
}
const accept = (ps) => Promise.all(ps.map((p) => p.emit("rematchAccept", { code: p.code })));
// the dealer may be anyone: pick the loser so a "kent" by someone else leaves chips with the others
async function round1(n) {
  const ps = await h.table(n, 1);
  await finish(ps);
  return ps;
}
const dealtTo = (ps, roundNum) => until(() => ps.every((p) => p.state.roundNum === roundNum && p.hand.length >= 14), 6000);

test("A pranon, bilanci bie në 50, B pranon → A pa karta; 2 lojtarë → loja nuk fillon", async () => {
  const [A, B] = await round1(2);
  const [ra] = await accept([A]);
  assert.equal(ra.ok, true, "A pranoi me bilanc të mjaftueshëm");
  h.balances[idOf(A)] = 50;                       // minimumi 200
  const p0 = pays();
  await accept([B]);
  await until(() => ended(A) === 1, 5000);
  assert.match(last(A, "gameEnded").message, /Nuk ke chips/);
  await wait(600);
  assert.equal(A.state.roundNum, 1, "A nuk merr karta");
  assert.equal(B.state.roundNum, 1, "me një lojtar loja nuk fillon");
  assert.equal(pays(), p0, "asnjë pagesë");
});

test("3 lojtarë: A bie nën minimumin pas pranimit → B dhe C luajnë pa A, një herë", async () => {
  const [A, B, C] = await round1(3);
  await accept([A]);
  h.balances[idOf(A)] = 50;
  await accept([B, C]);
  await dealtTo([B, C], 2);
  assert.equal(ended(A), 1);
  assert.equal(A.state.roundNum, 1, "A pa karta");
  assert.equal(B.state.players.length, 2);
  await wait(800);
  assert.equal(B.state.roundNum, 2, "asnjë nisje e dytë");
});

test("koha mbaron: A pranoi, bilanci bie, C nuk përgjigjet → B mbetet vetëm, pa lojë", async () => {
  const [A, B, C] = await round1(3);
  await accept([A, B]);
  h.balances[idOf(A)] = 50;
  const p0 = pays();
  await until(() => ended(C) === 1 && ended(A) === 1, MS + 4000);
  await wait(600);
  assert.equal(B.state.roundNum, 1, "pa lojë me një lojtar");
  assert.equal(A.state.roundNum, 1);
  assert.equal(pays(), p0);
});

test("koha mbaron me 4 lojtarë: A bie, D nuk përgjigjet → B dhe C luajnë", async () => {
  const [A, B, C, D] = await round1(4);
  await accept([A, B, C]);
  h.balances[idOf(A)] = 50;
  await dealtTo([B, C], 2);
  assert.equal(ended(A), 1);
  assert.equal(ended(D), 1);
  assert.equal(B.state.players.length, 2);
});

test("r.pending: lojtari që hyri gjatë lojës bie nën minimumin → pa karta", async () => {
  const ps = await h.table(2, 1);
  const q = await h.join(ps[0].code);
  await finish(ps);
  h.balances[idOf(q)] = 50;
  await accept(ps);
  await dealtTo(ps, 2);
  assert.equal(ended(q), 1, "q largohet");
  assert.equal(ps[0].state.players.length, 2);
  assert.ok(q.hand.length === 0 || q.state?.roundNum !== 2, "q nuk merr karta");
});

test("databaza dështon para shpërndarjes → askush pa bilanc të verifikuar nuk merr karta, pa lojë", async () => {
  const [A, B, C] = await round1(3);
  await accept([A, B]);                 // pranuan me bilanc të verifikuar
  h.balanceDown = 503;                  // pastaj databaza nuk lexohet më
  const p0 = pays();
  await until(() => [A, B, C].every((p) => ended(p) === 1), MS + 5000);
  assert.match(last(A, "gameEnded").message, /nuk u verifikua/);
  assert.match(last(B, "gameEnded").message, /nuk u verifikua/);
  await wait(600);
  assert.ok([A, B, C].every((p) => p.state.roundNum === 1), "loja nuk fillon");
  assert.equal(pays(), p0, "asnjë pagesë");
});

test("databaza dështon për një lojtar → vetëm ai pa karta, të tjerët luajnë", async () => {
  const [A, B, C] = await round1(3);
  await accept([A, B]);
  const bad = idOf(A);
  h.hook = null;
  h.balanceFail = bad;
  await accept([C]).catch(() => {});
  await dealtTo([B, C], 2);
  assert.equal(ended(A), 1);
  assert.match(last(A, "gameEnded").message, /nuk u verifikua/);
  h.balanceFail = null;
});

// Kontrolli i pavarur 2: një lojtar hyn (r.pending) GJATË verifikimit
// (databaza me vonesë 300 ms) — verifikohet para shpërndarjes.
// skip: balance reads that come before the start check (e.g. the accept check)
async function joinDuringCheck(code, balance, skip = 0) {
  const before = (h.balanceReads || 0) + skip;
  await until(() => (h.balanceReads || 0) > before, 5000);   // the start check is running
  const q = await h.join(code);
  h.balances[idOf(q)] = balance;                              // read after the delay
  return q;
}

test("pranim normal: hyn gjatë kontrollit me bilanc 50 → pa karta; të tjerët luajnë", async () => {
  const [A, B] = await round1(2);
  await accept([A]);
  h.balanceDelay = 300;
  const go = accept([B]);
  const q = await joinDuringCheck(A.code, 50, 1);   // 1 = B's accept check
  await go;
  await dealtTo([A, B], 2);
  await until(() => ended(q) === 1, 3000);
  assert.match(last(q, "gameEnded").message, /Nuk ke chips/);
  assert.equal(q.hand.length, 0, "q nuk merr karta");
  assert.equal(A.state.players.length, 2);
});

test("pranim normal: hyn gjatë kontrollit me bilanc të mjaftueshëm → verifikohet dhe luan", async () => {
  const [A, B] = await round1(2);
  await accept([A]);
  h.balanceDelay = 300;
  const go = accept([B]);
  const q = await joinDuringCheck(A.code, 10000, 1);
  await go;
  await dealtTo([A, B, q], 2);
  assert.equal(ended(q), 0);
  assert.equal(A.state.players.length, 3);
});

test("koha mbaron: hyn gjatë kontrollit me bilanc 50 → pa karta; të tjerët luajnë", async () => {
  const [A, B, C] = await round1(3);
  await accept([A, B]);                    // C nuk përgjigjet
  h.balanceDelay = 300;
  const q = await joinDuringCheck(A.code, 50);
  await dealtTo([A, B], 2);
  await until(() => ended(q) === 1 && ended(C) === 1, 3000);
  assert.equal(q.hand.length, 0, "q nuk merr karta");
  assert.equal(A.state.players.length, 2);
});
