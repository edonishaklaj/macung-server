// Pika 06: chips, payments, wins and losses in the hard moments: a slow or
// failing database, two finish requests at once, a lost connection or a
// refresh while the chips are being paid out, the next round starting before
// the payments are done, guests, pending players, empty balances.
// Test accounts only (fake database), never real balances.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, bySeat, move } = require("./helpers/harness");

let h;
test.before(async () => {
  h = harness({ RECONNECT_GRACE_MS: "3000", OFFLINE_TURN_MS: "1500", CHIPS_RETRY_MS: "50,100,150" },
    { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
  await h.start();
});
test.after(() => h.stop());
test.afterEach(() => { h.hook = null; });

const uid = (p) => h.ids["t-" + p.name];
const calls = (fn, ps) => h.rpc.filter((x) => x.fn === fn && !x.failed && (!ps || ps.some((p) => uid(p) === x.body.p_user)));
const dealerOf = (ps) => bySeat(ps, ps[0].state.current);
// The dealer (15 cards, discard phase) closes the round at once
async function dealerWins(ps, type = "kent") {
  const d = dealerOf(ps);
  const n = ps.map((p) => p.saw("gameFinished").length);
  d.s.emit("finishGame", { code: d.code, type });
  await until(() => ps.every((p, i) => !p.s.connected || p.saw("gameFinished").length > n[i]));
  return d;
}

test("1. Kënt / Maçung with 2, 3, 4 players on every table: each loser pays once, the winner gets their sum once", async () => {
  const V = { 1: [100, 200], 2: [200, 400], 3: [500, 1000], 4: [1000, 2000], 5: [2000, 4000] };
  for (const t of [1, 2, 3, 4, 5]) for (const n of [2, 3, 4]) for (const [i, type] of ["kent", "macung"].entries()) {
    const ps = await h.table(n, t);
    const before = h.total();
    const d = await dealerWins(ps, type);
    const val = V[t][i];
    await until(() => calls("apply_online_chips", ps).length === 1);
    assert.equal(h.balanceOf(d), 10000 + val * (n - 1));
    ps.filter((p) => p !== d).forEach((p) => assert.equal(h.balanceOf(p), 10000 - val));
    assert.equal(h.total(), before);
    assert.equal(calls("debit_online_chips", ps).length, n - 1);
    ps.forEach((p) => p.s.disconnect());
  }
});

test("2. Two finish requests almost at once (same player twice, and another player) → paid once", async () => {
  const ps = await h.table(3, 2);
  const d = dealerOf(ps);
  const other = ps.find((p) => p !== d);
  d.s.emit("finishGame", { code: d.code, type: "macung" });
  d.s.emit("finishGame", { code: d.code, type: "macung" });
  other.s.emit("finishGame", { code: other.code, type: "kent" });
  await until(() => calls("apply_online_chips", ps).length >= 1);
  await wait(300);
  assert.equal(calls("apply_online_chips", ps).length, 1);
  assert.equal(calls("debit_online_chips", ps).length, 2);
  assert.equal(h.balanceOf(d), 10000 + 800);
  assert.equal(ps[0].saw("gameFinished").length, 1);
  assert.equal(calls("record_online_round", ps).length, 3);
});

test("3. Fewer chips than owed, and a zero balance: they pay what they have, the winner gets only that, nobody below 0", async () => {
  const ps = await h.table(3, 3, { balances: [10000, 30, 0] });
  const d = dealerOf(ps);
  const before = h.total();
  await dealerWins(ps, "kent"); // table 3: Kent ◆5.00
  const losers = ps.filter((p) => p !== d);
  const really = losers.reduce((a, p) => a + Math.min({ 10000: 500, 30: 30, 0: 0 }[h.opening["t-" + p.name] ?? 10000], 500), 0);
  await until(() => calls("apply_online_chips", ps).length === 1 || really === 0);
  await wait(200);
  assert.equal(h.total(), before, "nothing created, nothing lost");
  Object.values(h.balances).forEach((b) => assert.ok(b >= 0));
  const real = ps[0].saw("paymentsSettled").at(-1).data.payments;
  assert.equal(real[d.seat], really, "the winner is shown what really arrived");
});

test("4. Surrender fee: taken once even if the player loses the connection and comes back; it goes to the winner", async () => {
  const ps = await h.table(3, 1);
  await move(ps); // dealer discards
  const s = bySeat(ps, ps[0].state.current);
  s.s.emit("surrender", { code: s.code });
  await until(() => ps[0].saw("playerSurrendered").length === 1);
  s.drop(); await wait(100); await s.back();
  s.s.emit("surrender", { code: s.code }); // a second try does nothing
  const w = bySeat(ps, ps.find((p) => p !== s).state.current);
  w.s.emit("drawDeck", { code: w.code });
  await until(() => w.hand.length === 15 && w.state.phase === "discard");
  w.s.emit("finishGame", { code: w.code, type: "kent" });
  await until(() => calls("apply_online_chips", ps).length === 1);
  const fees = calls("debit_online_chips", [s]);
  assert.equal(fees.length, 1);
  assert.equal(fees[0].body.p_amount, 50);
  assert.equal(h.balanceOf(s), 10000 - 50);
  assert.equal(h.balanceOf(w), 10000 + 50 + 100);
});

test("5. Surrender, then leave the table: the fee is not lost (winner gets it) and the loss is saved once", async () => {
  const ps = await h.table(4, 4);
  await move(ps);
  const s = bySeat(ps, ps[0].state.current);
  s.s.emit("surrender", { code: s.code });
  await until(() => ps[0].saw("playerSurrendered").length === 1);
  const rest = ps.filter((p) => p !== s);
  s.leave();
  await until(() => rest[0].saw("playerLeft").length === 1 && rest[0].state.current !== s.seat);
  const w = bySeat(rest, rest[0].state.current);
  w.s.emit("drawDeck", { code: w.code });
  await until(() => w.hand.length === 15 && w.state.phase === "discard");
  w.s.emit("finishGame", { code: w.code, type: "kent" });
  await until(() => calls("apply_online_chips", ps).length === 1);
  await until(() => calls("record_online_round", ps).length === 4);
  assert.equal(h.balanceOf(w), 10000 + 500 + 2 * 1000);
  assert.equal(h.balanceOf(s), 10000 - 500);
  const sRec = calls("record_online_round", [s]);
  assert.equal(sRec.length, 1, "the leaver's loss is in their stats once");
  assert.deepEqual(sRec[0].body, { p_user: uid(s), p_won: false, p_amount: 500 });
});

test("6. Internet lost at the round end, back after the chips were paid: no payment repeated, result shown", async () => {
  const ps = await h.table(3, 2);
  const d = dealerOf(ps);
  const L = ps.find((p) => p !== d);
  L.drop();
  await wait(100);
  await dealerWins(ps.filter((p) => p !== L), "kent");
  await until(() => calls("record_online_round", ps).length === 3);
  const n = h.rpc.length;
  await L.back();
  await until(() => L.saw("roundResult").length === 1);
  await wait(300);
  assert.equal(h.rpc.length, n, "coming back changes no money");
  assert.equal(h.balanceOf(L), 10000 - 200);
  assert.equal(L.saw("roundResult")[0].data.payments[L.seat], -200);
});

test("7. Refresh (connection drop + rejoin) while the database is slow and paying out: paid once", async () => {
  h.hook = (fn) => (fn === "debit_online_chips" || fn === "apply_online_chips" ? { delay: 600 } : null);
  const ps = await h.table(3, 1);
  const before = h.total();
  const d = dealerOf(ps);
  d.s.emit("finishGame", { code: d.code, type: "macung" });
  await until(() => ps[0].saw("gameFinished").length === 1);
  d.drop(); ps[1].drop(); ps[2].drop();
  await wait(100);
  await Promise.all(ps.map((p) => p.back()));
  await until(() => calls("apply_online_chips", ps).length === 1, 5000);
  await wait(800);
  assert.equal(calls("debit_online_chips", ps).length, 2);
  assert.equal(calls("apply_online_chips", ps).length, 1);
  assert.equal(h.balanceOf(d), 10000 + 400);
  assert.equal(h.total(), before);
});

test("8. Next round starts while the previous payments are still running (slow database): each round paid once, right amounts", async () => {
  h.hook = (fn) => (fn === "debit_online_chips" || fn === "apply_online_chips" ? { delay: 400 } : null);
  const ps = await h.table(2, 5);
  const before = h.total();
  const d1 = await dealerWins(ps, "kent"); // ◆20
  ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
  await until(() => ps.every((p) => p.state.roundNum === 2 && p.state.phase === "discard" && p.hand.length >= 14));
  const d2 = await dealerWins(ps, "macung"); // ◆40
  await until(() => calls("apply_online_chips", ps).length === 2, 5000);
  await wait(500);
  const exp = { [uid(d1)]: 2000, [uid(ps.find((p) => p !== d1))]: -2000 };
  exp[uid(d2)] += 4000; exp[uid(ps.find((p) => p !== d2))] -= 4000;
  ps.forEach((p) => assert.equal(h.balanceOf(p), 10000 + exp[uid(p)]));
  assert.equal(h.total(), before);
  // each round's real amounts go with their own round number
  const settled = ps[0].saw("paymentsSettled").map((e) => e.data);
  assert.deepEqual(settled.map((x) => x.roundNum).sort(), [1, 2]);
  assert.equal(calls("record_online_round", ps).length, 4);
});

// Korrigjimi 01: with the old database functions a 5xx answer is "unknown"
// (it may come after the database saved it): never sent again, never shown as paid
test("9. Winner's payment saved but answered 503: not sent again (paid once), reported UNKNOWN (not UNPAID), screen shows 0", async () => {
  h.hook = (fn) => (fn === "apply_online_chips" ? { after: 503 } : null);
  const ps = await h.table(2, 1);
  const before = h.total();
  const d = await dealerWins(ps, "kent");
  await until(() => ps[0].saw("paymentsSettled").length === 1, 5000);
  await wait(200);
  assert.equal(h.rpc.filter((x) => x.fn === "apply_online_chips" && ps.some((p) => uid(p) === x.body.p_user)).length, 1, "sent once");
  assert.equal(h.balanceOf(d), 10100, "the database saved it once");
  assert.equal(h.total(), before);
  assert.equal(ps[0].saw("paymentsSettled")[0].data.payments[d.seat], 0, "not confirmed → not shown as paid");
  const mine = h.reports().filter((r) => r.room === h.roomRef(d.code));
  assert.ok(mine.some((r) => r.cat === "chips.unknown" && r.kind === "credit" && r.due === 100 && r.op), "UNKNOWN with the op id");
  assert.ok(!mine.some((r) => r.cat === "chips.unpaid"), "not UNPAID: a manual fix would pay twice");
});

test("10. Loser's charge answered 500: not sent again; nothing confirmed → the winner is not paid it; UNKNOWN reported", async () => {
  h.hook = (fn) => (fn === "debit_online_chips" ? { status: 500 } : null);
  const ps = await h.table(2, 2);
  const before = h.total();
  const d = await dealerWins(ps, "macung");
  const L = ps.find((p) => p !== d);
  await until(() => h.reports().some((r) => r.cat === "chips.unknown" && r.room === h.roomRef(d.code)), 5000);
  await wait(200);
  assert.equal(h.rpc.filter((x) => x.fn === "debit_online_chips" && x.body.p_user === uid(L)).length, 1, "sent once");
  assert.equal(calls("apply_online_chips", ps).length, 0, "no chips from nothing");
  assert.equal(h.total(), before);
  const rep = h.reports().find((r) => r.cat === "chips.unknown" && r.room === h.roomRef(d.code));
  assert.equal(rep.kind, "debit"); assert.equal(rep.requested, 400);
});

test("11. Clear refusal (400): UNPAID (surely not paid, safe to fix once); screens get what really moved; stats count only saved", async () => {
  h.hook = (fn) => (fn === "apply_online_chips" ? { status: 400 } : null);
  const ps = await h.table(2, 3);
  const d = await dealerWins(ps, "kent");
  await until(() => ps[0].saw("paymentsSettled").length === 1, 8000);
  const real = ps[0].saw("paymentsSettled")[0].data.payments;
  assert.equal(real[d.seat], 0, "the winner is not told they got chips that were not saved");
  assert.equal(h.balanceOf(d), 10000);
  // Pika 09: logged for a manual fix — the account as a ref (sha256), never the id itself
  const ref = "u" + require("crypto").createHash("sha256").update(uid(d)).digest("hex").slice(0, 12);
  assert.ok(h.logs.some((l) => l.includes("UNPAID") && l.includes(ref) && l.includes("500") && l.includes('"result":"failed"')), "logged for a manual fix");
  assert.ok(!h.logs.some((l) => l.includes("UNPAID") && l.includes(uid(d))), "the account id itself is not in the log");
  assert.ok(!h.reports().some((r) => r.cat === "chips.unknown" && r.room === h.roomRef(d.code)));
  await until(() => calls("record_online_round", [d]).length === 1);
  assert.equal(calls("record_online_round", [d])[0].body.p_amount, 0, "stats count only what was saved");
});

test("12. No guests at an online table: entering without a checked session is refused, no room, no database call", async () => {
  const g = h.player("G");
  const before = h.rpc.length;
  const known = new Set(Object.keys(h.balances));
  const sumKnown = () => [...known].reduce((a, id) => a + h.balances[id], 0);
  const total = sumKnown();
  for (const accessToken of [undefined, "", "wrong", "anon-G"]) {
    const r = await g.emit("createRoom", { playerName: "G", tableId: 1, accessToken });
    assert.equal(r.code, "AUTH_REQUIRED");
    assert.equal(r.token, undefined);
  }
  // (calls still finishing from the previous test are not this player's)
  const mine = h.rpc.slice(before).filter((x) => !known.has(x.body.p_user));
  assert.equal(mine.length, 0, "no money call for the refused player");
  assert.equal(sumKnown(), total, "no balance changed");
  g.s.close();
});

test("13. A player waiting for the next round (pending) is not in the payments and pays nothing", async () => {
  const ps = await h.table(2, 2);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  await dealerWins(ps, "macung");
  await until(() => calls("apply_online_chips", ps).length === 1);
  await wait(200);
  assert.equal(h.rpc.filter((x) => x.body.p_user === h.ids["t-" + q.name] && x.fn !== "record_online_round").length, 0);
  assert.equal(calls("record_online_round").filter((x) => x.body.p_user === h.ids["t-" + q.name]).length, 0);
  assert.equal(ps[0].saw("gameFinished")[0].data.payments[q.seat], undefined);
  assert.equal(h.balances[h.ids["t-" + q.name]], 10000);
});

test("14. Leaving without surrendering: pays once at the end (not twice), the winner gets it", async () => {
  const ps = await h.table(3, 5);
  await move(ps);
  const cur = bySeat(ps, ps[0].state.current);
  const L = ps.find((p) => p !== cur);
  const rest = ps.filter((p) => p !== L);
  L.leave();
  await until(() => rest[0].saw("playerLeft").length === 1);
  cur.s.emit("drawDeck", { code: cur.code });
  await until(() => cur.hand.length === 15 && cur.state.phase === "discard");
  cur.s.emit("finishGame", { code: cur.code, type: "kent" });
  await until(() => calls("apply_online_chips", ps).length === 1);
  assert.equal(calls("debit_online_chips", [L]).length, 1);
  assert.equal(h.balanceOf(L), 10000 - 2000);
  assert.equal(h.balanceOf(cur), 10000 + 2 * 2000);
});

test("15. The server decides: a finish request out of turn, or after the round ended, moves no chips", async () => {
  const ps = await h.table(3, 1);
  const d = dealerOf(ps);
  const other = ps.find((p) => p !== d);
  other.s.emit("finishGame", { code: other.code, type: "macung" });
  await until(() => other.saw("finishRejected").length === 1);
  assert.equal(calls("debit_online_chips", ps).length, 0);
  await dealerWins(ps, "kent");
  await until(() => calls("apply_online_chips", ps).length === 1);
  await until(() => calls("record_online_round", ps).length === 3); // the stats come right after
  const n = h.rpc.length;
  d.s.emit("finishGame", { code: d.code, type: "macung" });
  ps.forEach((p) => p.s.emit("surrender", { code: p.code }));
  await wait(300);
  assert.equal(h.rpc.length, n);
});
