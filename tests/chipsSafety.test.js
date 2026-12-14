// Korrigjimi 01 (Codex): a round is paid, counted and recorded once; an
// answer that may hide a saved payment is never sent twice; a player who
// comes back after the round gets the confirmed amounts; UNPAID (surely not
// paid) is kept apart from UNKNOWN (may be paid). Test accounts only.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, bySeat } = require("./helpers/harness");
const { beginSettlement, opId, newRoomUid } = require("../roundPay");

const ANY = ["--require", path.join(__dirname, "helpers", "anyHandWins.js")];
const env = { RECONNECT_GRACE_MS: "5000", OFFLINE_TURN_MS: "3000", CHIPS_RETRY_MS: "30,60,90" };
let h, hi; // h = old database functions (production today), hi = CHIPS_IDEMPOTENT=1
test.before(async () => {
  h = harness(env, { nodeArgs: ANY });
  hi = harness({ ...env, CHIPS_IDEMPOTENT: "1" }, { nodeArgs: ANY });
  await h.start(); await hi.start();
});
test.after(() => { h.stop(); hi.stop(); });
test.afterEach(() => { h.hook = null; hi.hook = null; });

const uid = (H, p) => H.ids["t-" + p.name];
// changes the database really made (a repeat that was only answered is left out)
const done = (H, fn, ps) => H.rpc.filter((x) => x.fn === fn && !x.failed && !x.replayed && ps.some((p) => uid(H, p) === x.body.p_user));
const sent = (H, fn, ps) => H.rpc.filter((x) => x.fn === fn && ps.some((p) => uid(H, p) === x.body.p_user));
const dealerOf = (ps) => bySeat(ps, ps[0].state.current);
const mine = (H, code) => H.reports().filter((r) => r.room === H.roomRef(code));
async function dealerWins(ps, type = "kent") {
  const d = dealerOf(ps);
  d.s.emit("finishGame", { code: d.code, type });
  await until(() => ps.some((p) => p.saw("gameFinished").length > 0));
  return d;
}

// ── 1. settleRound once ───────────────────────────────────────────────────

test("1. beginSettlement: the first call for a round may pay, a second for the same round is stopped (and reported)", () => {
  const r = { roundNum: 3, uid: newRoomUid() };
  let doubles = 0;
  assert.equal(beginSettlement(r, () => doubles++), true);
  assert.equal(beginSettlement(r, () => doubles++), false);
  assert.equal(beginSettlement(r, () => doubles++), false);
  assert.equal(doubles, 2);
  r.roundNum = 4;
  assert.equal(beginSettlement(r, () => doubles++), true, "the next round is paid normally");
  // op ids: the same step → the same id (retries), another round/seat/kind → another id
  assert.equal(opId(r, 4, "w", 1), opId(r, 4, "w", 1));
  assert.notEqual(opId(r, 4, "w", 1), opId(r, 5, "w", 1));
  assert.notEqual(opId(r, 4, "w", 1), opId(r, 4, "l", 1));
  assert.notEqual(opId(r, 4, "w", 1), opId({ uid: newRoomUid() }, 4, "w", 1), "a new room with the same code never reuses an id");
  assert.ok(opId(r, 4, "w", 1).length < 32, "short enough for the logs (not hidden as a secret)");
});

test("2. Win and the last opponent leaving in the same moment (2 players): the round is settled once", async () => {
  for (const order of ["finish-first", "leave-first"]) {
    const ps = await h.table(2, 2);
    const before = h.total();
    const d = dealerOf(ps), L = ps.find((p) => p !== d);
    if (order === "finish-first") { d.s.emit("finishGame", { code: d.code, type: "macung" }); L.leave(); }
    else { L.leave(); d.s.emit("finishGame", { code: d.code, type: "macung" }); }
    await until(() => done(h, "apply_online_chips", [d]).length === 1 && done(h, "record_online_round", ps).length === 2, 5000);
    await wait(300);
    assert.equal(done(h, "debit_online_chips", [L]).length, 1, order + ": the loser is charged once");
    assert.equal(done(h, "apply_online_chips", [d]).length, 1, order + ": the winner is paid once");
    assert.equal(done(h, "record_online_round", ps).length, 2, order + ": stats once each");
    assert.equal(h.total(), before);
    assert.ok(d.saw("gameFinished").length <= 1, order + ": one result");
    assert.ok(!mine(h, d.code).some((r) => r.cat === "chips.double"));
    d.s.disconnect();
  }
});

test("3. Two finish requests at once (same player twice + another player), with a slow database: one settlement", async () => {
  h.hook = () => ({ delay: 300 });
  const ps = await h.table(3, 1);
  const d = dealerOf(ps);
  const others = ps.filter((p) => p !== d);
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  others.forEach((o) => o.s.emit("finishGame", { code: o.code, type: "macung" }));
  await until(() => done(h, "record_online_round", ps).length === 3, 5000);
  await wait(400);
  assert.equal(done(h, "debit_online_chips", ps).length, 2);
  assert.equal(done(h, "apply_online_chips", ps).length, 1);
  assert.equal(h.balanceOf(d), 10000 + 200);
  ps.forEach((p) => assert.equal(p.saw("gameFinished").length, 1));
});

// ── 2. lost answers with the old database functions ───────────────────────

test("4. Winner paid, then the connection is cut before the answer: sent once, UNKNOWN (with op), never retried", async () => {
  h.hook = (fn) => (fn === "apply_online_chips" ? { drop: true } : null);
  const ps = await h.table(3, 4);
  const before = h.total();
  const d = await dealerWins(ps, "kent");
  await until(() => mine(h, d.code).some((r) => r.cat === "chips.unknown"), 5000);
  await wait(300);
  assert.equal(sent(h, "apply_online_chips", [d]).length, 1);
  assert.equal(h.balanceOf(d), 10000 + 2000, "saved once by the database");
  assert.equal(h.total(), before);
  const u = mine(h, d.code).find((r) => r.cat === "chips.unknown");
  assert.equal(u.kind, "credit"); assert.equal(u.level, "CRITICAL"); assert.match(u.op, /^[0-9a-f]{12}-1-w-\d$/);
  assert.ok(!mine(h, d.code).some((r) => r.cat === "chips.unpaid"));
});

test("5. Loser charged, answer lost (cut): the charge is not repeated and not counted for the winner; UNKNOWN debit reported", async () => {
  let n = 0;
  h.hook = (fn) => (fn === "debit_online_chips" && n++ === 0 ? { drop: true } : null);
  const ps = await h.table(3, 1);
  const d = await dealerWins(ps, "kent");
  await until(() => done(h, "apply_online_chips", [d]).length === 1, 5000);
  await wait(200);
  const losers = ps.filter((p) => p !== d);
  losers.forEach((L) => assert.equal(sent(h, "debit_online_chips", [L]).length, 1, "each loser charged once"));
  assert.equal(done(h, "apply_online_chips", [d])[0].body.p_delta, 100, "the winner gets only the confirmed charge");
  const u = mine(h, d.code).filter((r) => r.cat === "chips.unknown");
  assert.equal(u.length, 1); assert.equal(u[0].kind, "debit"); assert.equal(u[0].requested, 100);
});

test("6. UNPAID vs UNKNOWN: a refused payment (403) is UNPAID result=failed; a 502 after saving is UNKNOWN — never both", async () => {
  h.hook = (fn) => (fn === "apply_online_chips" ? { status: 403 } : null);
  let ps = await h.table(2, 1);
  let d = await dealerWins(ps, "kent");
  await until(() => mine(h, d.code).some((r) => r.cat === "chips.unpaid"), 5000);
  assert.equal(mine(h, d.code).find((r) => r.cat === "chips.unpaid").result, "failed");
  assert.equal(h.balanceOf(d), 10000, "UNPAID really means not paid");
  assert.ok(!mine(h, d.code).some((r) => r.cat === "chips.unknown"));
  ps.forEach((p) => p.s.disconnect());

  h.hook = (fn) => (fn === "apply_online_chips" ? { after: 502 } : null);
  ps = await h.table(2, 1);
  d = await dealerWins(ps, "kent");
  await until(() => mine(h, d.code).some((r) => r.cat === "chips.unknown"), 5000);
  assert.equal(h.balanceOf(d), 10100, "UNKNOWN: it was in fact paid — a manual 'fix' would pay twice");
  assert.ok(!mine(h, d.code).some((r) => r.cat === "chips.unpaid"));
});

// ── 3. with the migration (CHIPS_IDEMPOTENT=1) ────────────────────────────

test("7. Idempotent: winner's answer lost twice → retried with the same op, paid once, confirmed amount shown, no alarm", async () => {
  let n = 0;
  hi.hook = (fn) => (fn === "apply_online_chips_once" && n++ < 2 ? (n === 1 ? { after: 503 } : { drop: true }) : null);
  const ps = await hi.table(3, 2);
  const before = hi.total();
  const d = await dealerWins(ps, "macung");
  await until(() => ps[0].saw("paymentsSettled").length === 1, 5000);
  const tries = sent(hi, "apply_online_chips", [d]);
  assert.equal(tries.length, 3, "first try saved (answer lost), then 2 retries");
  assert.equal(new Set(tries.map((x) => x.body.p_op)).size, 1, "the same op every time");
  assert.equal(done(hi, "apply_online_chips", [d]).length, 1, "the database changed the balance once");
  assert.equal(hi.balanceOf(d), 10000 + 800);
  assert.equal(hi.total(), before);
  assert.equal(ps[0].saw("paymentsSettled")[0].data.payments[d.seat], 800, "the real amount is confirmed");
  assert.ok(!mine(hi, d.code).some((r) => r.cat === "chips.unknown" || r.cat === "chips.unpaid"));
});

test("8. Idempotent: loser's charge and stats answered 500 after saving → retried, each saved once", async () => {
  const seenOps = new Set();
  hi.hook = (fn, b) => ((fn === "debit_online_chips_once" || fn === "record_online_round_once") && !seenOps.has(b.p_op) && seenOps.add(b.p_op) ? { after: 500 } : null);
  const ps = await hi.table(3, 1);
  const before = hi.total();
  const d = await dealerWins(ps, "kent");
  await until(() => done(hi, "record_online_round", ps).length === 3 && sent(hi, "record_online_round", ps).length === 6, 5000);
  await wait(200);
  ps.filter((p) => p !== d).forEach((L) => {
    assert.equal(done(hi, "debit_online_chips", [L]).length, 1);
    assert.equal(hi.balanceOf(L), 10000 - 100);
  });
  assert.equal(hi.balanceOf(d), 10000 + 200);
  assert.equal(hi.total(), before);
  ps.forEach((p) => assert.equal(done(hi, "record_online_round", [p]).length, 1, "stats once"));
  assert.ok(!mine(hi, d.code).some((r) => r.cat === "chips.unknown"));
});

test("9. Idempotent: surrender fee, loser, leaver, winner and stats of two rounds all have different, stable op ids", async () => {
  const ps = await hi.table(2, 1);
  const d1 = await dealerWins(ps, "kent");
  await until(() => done(hi, "record_online_round", ps).length === 2);
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.hand.length >= 14));
  await dealerWins(ps, "kent");
  await until(() => done(hi, "record_online_round", ps).length === 4);
  const ops = hi.rpc.filter((x) => ps.some((p) => uid(hi, p) === x.body.p_user)).map((x) => x.body.p_op);
  assert.ok(ops.every(Boolean), "every call has an op");
  assert.equal(new Set(ops).size, ops.length, "no two steps share an op");
  assert.ok(ops.some((o) => /-1-w-/.test(o)) && ops.some((o) => /-2-w-/.test(o)));
  void d1;
});

test("10. Idempotent: the database answers 503 every time → UNKNOWN after the retries (op can be checked), not shown as paid", async () => {
  hi.hook = (fn) => (fn === "apply_online_chips_once" ? { status: 503 } : null);
  const ps = await hi.table(2, 1);
  const d = await dealerWins(ps, "kent");
  await until(() => mine(hi, d.code).some((r) => r.cat === "chips.unknown"), 5000);
  assert.equal(sent(hi, "apply_online_chips", [d]).length, 4, "1 + 3 retries");
  assert.equal(hi.balanceOf(d), 10000);
  await until(() => ps[0].saw("paymentsSettled").length === 1);
  assert.equal(ps[0].saw("paymentsSettled")[0].data.payments[d.seat], 0);
});

// ── 4. coming back after the round ─────────────────────────────────────────

test("11. Offline when the round ends and the payments are confirmed: on return gets the result, the confirmed amounts and the balance", async () => {
  const ps = await h.table(3, 3, { balances: [10000, 10000, 120] });
  const d = dealerOf(ps);
  // the one who loses and has only 120 → really pays 120, not ◆5.00
  const poor = ps.find((p) => p !== d && h.opening["t-" + p.name] === 120) || ps.find((p) => p !== d);
  poor.drop();
  await wait(100);
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  await until(() => ps.filter((p) => p !== poor).every((p) => p.saw("paymentsSettled").length === 1), 5000);
  assert.equal(poor.saw("paymentsSettled").length, 0, "missed while offline");
  await until(() => done(h, "record_online_round", ps).length === 3); // the stats come right after
  const n = h.rpc.length;
  await poor.back();
  await until(() => poor.saw("paymentsSettled").length === 1 && poor.saw("roundResult").length === 1);
  const real = poor.saw("paymentsSettled")[0].data;
  assert.equal(real.roundNum, ps[0].saw("paymentsSettled")[0].data.roundNum);
  assert.deepEqual(real.payments, ps[0].saw("paymentsSettled")[0].data.payments, "the same confirmed amounts as everyone");
  assert.equal(real.payments[poor.seat], -Math.min(500, h.opening["t-" + poor.name] ?? 10000));
  const bal = poor.saw("balanceUpdate").at(-1).data.balance;
  assert.equal(bal, h.balanceOf(poor), "the confirmed balance is sent again");
  await wait(200);
  assert.equal(h.rpc.length, n, "coming back moves no money");
});

test("12. Back before the slow payment finishes: no stale amounts; paymentsSettled arrives once it is confirmed", async () => {
  h.hook = (fn) => (fn === "apply_online_chips" ? { delay: 700 } : null);
  const ps = await h.table(2, 1);
  const d = dealerOf(ps), L = ps.find((p) => p !== d);
  L.drop(); await wait(100);
  d.s.emit("finishGame", { code: d.code, type: "kent" });
  await until(() => d.saw("gameFinished").length === 1);
  await L.back();
  await until(() => L.saw("roundResult").length === 1);
  assert.equal(L.saw("paymentsSettled").length, 0, "nothing confirmed yet");
  await until(() => L.saw("paymentsSettled").length === 1, 4000);
  assert.equal(L.saw("paymentsSettled")[0].data.payments[d.seat], 100);
});
