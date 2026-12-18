// Online play only with a session checked by Supabase (test sessions only).
// createRoom / joinRoom / findRoom / rejoinRoom are refused without a valid,
// non-anonymous session, and when the check itself fails. Nothing is created,
// no seat is taken, no money call is made, no balance changes. Another
// account holding the seat token is refused without moving the owner.
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, wait, until, move, cur, bySeat, surrenderAll } = require("./helpers/harness");

const GRACE_MS = 1500;
const h = harness({ RECONNECT_GRACE_MS: String(GRACE_MS), OFFLINE_TURN_MS: "60000", CHIPS_IDEMPOTENT: "1" });
test.before(() => h.start());
test.after(() => h.stop());
test.afterEach(() => { h.authDown = null; h.authDelay = 0; h.sockets.forEach((s) => s.close()); });

const roomsCreated = () => h.logs.filter((l) => l.startsWith("Room deleted:")).length;
const snapshot = () => ({ rpc: h.rpc.length, total: h.total(), accounts: Object.keys(h.balances).length });

async function tryAll(p, accessToken, { code, token } = {}) {
  const out = {};
  out.createRoom = await p.emit("createRoom", { playerName: "X", tableId: 1, accessToken });
  out.findRoom = await p.emit("findRoom", { playerName: "X", tableId: 1, accessToken });
  if (code) out.joinRoom = await p.emit("joinRoom", { playerName: "X", code, accessToken });
  if (code && token) out.rejoinRoom = await p.emit("rejoinRoom", { code, token, fresh: true, accessToken });
  return out;
}

test("1. no session, empty, wrong/expired and anonymous sessions → AUTH_REQUIRED on all four entries", async () => {
  const ps = await h.table(2);
  const a = ps[1];
  const before = snapshot();
  const handsBefore = ps.map((p) => p.hand.length);
  const x = h.player("X");
  for (const accessToken of [undefined, "", "expired-token", "anon-X", 42]) {
    const res = await tryAll(x, accessToken, { code: a.code, token: a.token });
    for (const [ev, r] of Object.entries(res)) {
      assert.equal(r.code, "AUTH_REQUIRED", `${ev} with ${accessToken}`);
      assert.equal(r.token, undefined);
      assert.equal(r.seat, undefined);
    }
  }
  await wait(150);
  assert.equal(x.saw("yourHand").length, 0, "no cards");
  assert.equal(x.saw("gameUpdate").length, 0, "no table");
  assert.equal(x.saw("roomUpdate").length, 0, "not in a room");
  assert.equal(a.saw("sessionTaken").length, 0, "the owner keeps the seat");
  assert.ok(a.s.connected);
  assert.equal(ps[0].state.players.length, 2, "no extra player");
  assert.deepEqual(ps.map((p) => p.hand.length), handsBefore);
  const after = snapshot();
  assert.equal(after.rpc, before.rpc, "no money call");
  assert.equal(after.total - before.total, after.accounts > before.accounts ? 10000 : 0, "no balance change (only the anonymous test id's opening balance)");
  // the owner still plays
  await move(ps);
});

test("2. the check fails (5xx, unreachable) → AUTH_UNAVAILABLE + retry, nothing created", async () => {
  const ps = await h.table(2);
  const a = ps[1];
  const before = snapshot();
  const x = h.player("Y");
  for (const down of [503, 500, "drop"]) {
    h.authDown = down;
    const res = await tryAll(x, "t-Y", { code: a.code, token: a.token });
    for (const [ev, r] of Object.entries(res)) {
      assert.equal(r.code, "AUTH_UNAVAILABLE", `${ev} with ${down}`);
      assert.equal(r.retry, true);
    }
    // the seat owner's own rejoin while the check is down: refused, the seat is kept
    h.authDown = down;
    const own = await a.emit("rejoinRoom", { code: a.code, token: a.token, accessToken: "t-" + a.name });
    assert.equal(own.code, "AUTH_UNAVAILABLE");
  }
  h.authDown = null;
  await wait(100);
  assert.deepEqual(snapshot(), before);
  assert.equal(ps[0].state.players.length, 2);
  assert.equal(a.saw("sessionTaken").length, 0);
  // after the service is back, retrying works
  const r = await x.emit("createRoom", { playerName: "Y", tableId: 1, accessToken: "t-Y" });
  assert.ok(r.code && r.token);
  assert.ok(h.reports().some((rep) => rep.cat === "auth.verify"), "the failed check is reported");
  assert.ok(!h.logs.some((l) => l.includes("t-Y")), "no token in the logs");
});

test("3. another account with the seat token → refused, owner not moved, no cards to it", async () => {
  const ps = await h.table(2);
  const a = ps[1];
  const handA = a.hand.map((c) => c.id).join();
  const thief = h.player("Z");
  const r = await thief.emit("rejoinRoom", { code: a.code, token: a.token, fresh: true, accessToken: "t-Z" });
  assert.equal(r.code, "SEAT_OTHER_ACCOUNT");
  await wait(150);
  assert.equal(a.saw("sessionTaken").length, 0);
  assert.equal(thief.saw("yourHand").length + thief.saw("gameUpdate").length + thief.saw("balanceUpdate").length + thief.saw("roundResult").length, 0);
  assert.equal(a.hand.map((c) => c.id).join(), handA);
  // the owner keeps playing from the same connection
  await move(ps); await move(ps);
  // the owner's own session from a new tab works (newest tab plays)
  const tab2 = h.player(a.name + "b");
  const ok = await tab2.emit("rejoinRoom", { code: a.code, token: a.token, fresh: true, accessToken: "t-" + a.name });
  assert.equal(ok.seat, a.seat);
  await until(() => a.saw("sessionTaken").length === 1);
});

test("4. pending seat and fresh:true are covered too", async () => {
  const ps = await h.table(2);
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  const bad = h.player("W");
  for (const accessToken of [undefined, "anon-W", "t-W"]) {
    const r = await bad.emit("rejoinRoom", { code: q.code, token: q.token, fresh: true, accessToken });
    assert.ok(r.code === "AUTH_REQUIRED" || r.code === "SEAT_OTHER_ACCOUNT", JSON.stringify(r));
  }
  assert.equal(bad.saw("waitingForRound").length + bad.saw("gameUpdate").length, 0);
  assert.equal(q.saw("sessionTaken").length, 0);
  // the pending player's own refresh works
  const ok = await q.refresh();
  assert.equal(ok.pending, true, JSON.stringify(ok));
});

test("5. the connection closes while the check is running → no room, no seat", async () => {
  h.authDelay = 300;
  const x = h.player("V");
  await until(() => x.s.connected);
  x.s.emit("createRoom", { playerName: "V", tableId: 2, accessToken: "t-V" });
  x.s.emit("findRoom", { playerName: "V", tableId: 2, accessToken: "t-V" });
  await wait(50);
  x.s.disconnect();
  await wait(500);
  h.authDelay = 0;
  // a new player on table 2 finds no room left by the closed connection
  const y = h.player("U");
  const r = await y.emit("findRoom", { playerName: "U", tableId: 2, accessToken: "t-U" });
  assert.equal(r.seat, 0, "no hidden room was created by the closed connection");
});

test("6. double click while the check runs: one room only", async () => {
  h.authDelay = 150;
  const x = h.player("T");
  const [r1, r2] = await Promise.all([
    x.emit("createRoom", { playerName: "T", tableId: 1, accessToken: "t-T" }),
    x.emit("createRoom", { playerName: "T", tableId: 1, accessToken: "t-T" }),
  ]);
  assert.equal([r1, r2].filter((r) => r.token).length, 1);
  // a rejoin into another room while seated is refused after the check
  const ps = await h.table(2);
  const r3 = await x.emit("rejoinRoom", { code: ps[1].code, token: ps[1].token, accessToken: "t-" + ps[1].name });
  assert.ok(r3.error);
  assert.equal(ps[1].saw("sessionTaken").length, 0);
});

test("7. a real round with four test accounts: code entry, auto search, waiting, refresh, reconnect — paid once", async () => {
  const ps = await h.table(3, 3);
  // fourth player enters by code mid-round → waits (pending)
  const q = await h.join(ps[0].code);
  assert.equal(q.pending, true);
  // refresh and network loss of seated players
  const a = ps.find((p) => p !== cur(ps));
  await a.refresh();
  assert.ok(!a.rejoinRes.error, JSON.stringify(a.rejoinRes));
  await until(() => a.state && a.hand.length);
  const b = ps.find((p) => p !== a && p !== cur(ps));
  b.drop(); await wait(100); await b.back();
  assert.ok(!b.rejoinRes.error, JSON.stringify(b.rejoinRes));
  await move(ps);
  // end the round: the others surrender until one player is left (as in pending.test.js 11)
  const all = ps.map((p) => p.seat);
  const prev = (x) => { for (let i = 1; i <= 4; i++) { const y = (x + 4 - i) % 4; if (all.includes(y)) return y; } };
  const keep = bySeat(ps, prev(prev(cur(ps).seat)));
  await surrenderAll(ps, keep);
  await until(() => keep.saw("gameFinished").length >= 1, 6000);
  await wait(400);
  const debits = h.rpc.filter((x) => x.fn === "debit_online_chips" && !x.replayed);
  const ops = debits.map((x) => x.body.p_op);
  assert.equal(new Set(ops).size, ops.length, "no op charged twice");
  // auto search finds an open room for accounts
  const s1 = h.player("S1"), s2 = h.player("S2");
  const f1 = await s1.emit("findRoom", { playerName: "S1", tableId: 5, accessToken: "t-S1" });
  const f2 = await s2.emit("findRoom", { playerName: "S2", tableId: 5, accessToken: "t-S2" });
  assert.equal(f1.code, f2.code);
  // the same account can't take a second seat in that room from another tab
  const s1b = h.player("S1b");
  const dup = await s1b.emit("joinRoom", { playerName: "S1", code: f1.code, accessToken: "t-S1" });
  assert.ok(dup.error);
});
