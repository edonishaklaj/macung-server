// Pika 98: GET /api/admin/monitoring on the real server (child process) with a
// fake Supabase and real socket.io players. Test accounts only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { io: ioc } = require("socket.io-client");
const { harness, until, wait, cur, move, surrenderAll } = require("./helpers/harness");
const { createMonitoring, ProfileCache, cleanName } = require("../adminMonitoring");
const { Presence } = require("../presence");

const ADMIN = "00000000-0000-4000-8000-000000000001";
const h = harness({ ADMIN_USER_ID: ADMIN, ADMIN_RATE_MAX: "100000", ADMIN_RATE_MAX_TOTAL: "100000", RECONNECT_GRACE_MS: "60000" });
let ip = 0;
async function get(token = "t-admin", path = "/api/admin/monitoring", init = {}) {
  const res = await fetch(h.URL + path, { ...init, headers: { "x-forwarded-for": `10.1.0.${++ip % 250}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text), headers: res.headers };
}
const G = (n) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;
function tab(token, guest) {
  const s = ioc(h.URL + "/presence", { auth: { token, guest }, transports: ["websocket"], forceNew: true });
  h.sockets.push(s);
  return new Promise((r) => s.once("online", () => r(s)));
}
async function state(check, ms = 4000) {
  const t0 = Date.now();
  for (;;) {
    const b = (await get()).body;
    if (check(b)) return b;
    if (Date.now() - t0 > ms) throw new Error("timeout: " + check + "\n" + JSON.stringify(b, null, 1).slice(0, 3000));
    await wait(30);
  }
}
const who = (b, p) => b.players.find((x) => x.name === p.name);
const tableOf = (b, p) => b.tables.find((t) => t.players.some((x) => x.name === p.name));

test.before(async () => { await h.start(); assert.equal((await get("t-admin", "/api/admin/me")).status, 200); });
test.after(() => h.stop());
test.afterEach(async () => {
  h.authDown = null; h.profilesDown = null;
  for (const s of h.sockets.splice(0)) { if (s.nsp === "/") s.emit("leaveRoom", {}); s.close(); }
});

test("only the administrator: 200 / 403 / 401 / 503, never cached, GET only", async () => {
  const ok = await get();
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  assert.equal((await get("t-player")).status, 403);
  for (const t of [null, "anon-x", "expired-token"]) assert.equal((await get(t)).status, 401, String(t));
  h.authDown = 503;
  const down = await get();
  assert.deepEqual([down.status, down.body], [503, { error: "UNAVAILABLE" }]);
  h.authDown = 401;
  assert.equal((await get()).status, 401, "a session that ended");
  h.authDown = null;
  for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await get("t-admin", undefined, { method })).status, 404, method);
});

test("one account in several tabs counts once; guests are only a number; public count unchanged", async () => {
  await tab("t-Multi", G(1)); await tab("t-Multi", G(1)); await tab("t-Multi", G(2)); // 2 tabs + another device
  await tab(undefined, G(3)); const g = await tab(undefined, G(3)); await tab(undefined, G(4));
  let pub; g.on("online", (d) => (pub = d));
  h.profiles = { [h.ids["t-Multi"]]: { name: "Multi", icon: "🦁" } };
  const b = await state((x) => x.summary.online === 1 && x.summary.guests === 2);
  assert.equal(b.players.length, 1);
  assert.equal(b.players[0].status, "online");
  assert.equal(b.players[0].connected, true);
  assert.equal(b.players[0].table, null);
  assert.ok(b.players[0].connectedSeconds >= 0 && b.players[0].connectedSeconds < 10);
  await tab("t-Other", G(5));
  await until(() => pub);
  assert.deepEqual(pub, { players: 4 }, "the public number has the same meaning and only that field");
});

for (const n of [2, 3, 4]) test(`table with ${n} players: waiting → playing → round end → rematch`, async () => {
  const ps = [];
  for (let i = 0; i < n; i++) ps.push(h.player(`T${n}p${i}`));
  const [a] = ps;
  Object.assign(a, await a.emit("createRoom", { playerName: a.name, tableId: 2, accessToken: a.session() }));
  let b = await state((x) => tableOf(x, a));
  assert.equal(tableOf(b, a).status, "waiting");
  assert.equal(tableOf(b, a).round, null);
  assert.equal(tableOf(b, a).roundSeconds, null);
  assert.deepEqual([b.summary.activeTables, b.summary.waitingTables], [0, 1]);
  for (const p of ps.slice(1)) Object.assign(p, await p.emit("joinRoom", { playerName: p.name, code: a.code, accessToken: p.session() }));
  a.s.emit("startGame", { code: a.code });
  await until(() => ps.every((p) => p.state && p.hand.length >= 14));

  b = await state((x) => tableOf(x, a).status === "playing");
  const t = tableOf(b, a);
  assert.equal(t.category, 2);
  assert.deepEqual(t.fees, { surrender: 100, kent: 200, macung: 400 });
  assert.equal(t.players.length, n);
  assert.equal(t.round, 1);
  assert.ok(t.roundSeconds >= 0 && t.roundSeconds < 10);
  assert.ok(t.players.every((p) => p.status === "playing"));
  assert.deepEqual([b.summary.playing, b.summary.activeTables, b.summary.waitingTables], [n, 1, 0]);
  assert.equal(who(b, a).table.id, t.id);
  assert.equal(who(b, a).connectedSeconds, null, "no page connection known: no invented time");

  // someone who comes during the round waits for the next one
  if (n < 4) {
    const q = await h.join(a.code);
    b = await state((x) => who(x, q));
    assert.equal(who(b, q).status, "waiting");
    assert.equal(tableOf(b, q).players.length, n + 1);
    q.leave();
    await state((x) => !who(x, q));
  }
  await move(ps); // the dealer throws one card; then the others may surrender
  const keep = a;
  const first = cur(ps);
  if (n > 2) { // surrender: sits out, still at the table, not "playing"
    first.s.emit("surrender", { code: a.code });
    b = await state((x) => tableOf(x, a).players.find((p) => p.name === first.name).status === "surrendered");
    assert.equal(who(b, first).status, "waiting");
    assert.equal(b.summary.playing, n - 1);
  }
  await surrenderAll(ps, keep);
  b = await state((x) => tableOf(x, a).status === "ended");
  assert.equal(b.summary.playing, 0);
  assert.equal(b.summary.activeTables, 1);
  assert.equal(tableOf(b, a).roundSeconds, null);
  await ps[0].emit("rematchAccept", { code: a.code });
  if (n > 2) await state((x) => tableOf(x, a).status === "next");
  for (const p of ps.slice(1)) await p.emit("rematchAccept", { code: a.code });
  b = await state((x) => tableOf(x, a).status === "playing" && tableOf(x, a).round === 2);
  assert.equal(b.summary.playing, n);

  for (const p of ps) p.leave();
  b = await state((x) => x.tables.length === 0);
  assert.deepEqual([b.summary.tables, b.summary.players], [0, 0], "a deleted table is gone");
});

test("disconnect keeps the place (reconnecting), reconnect gives it back, never twice", async () => {
  const ps = await h.table(3);
  const p = ps[1];
  p.drop();
  let b = await state((x) => who(x, p)?.status === "reconnecting");
  assert.equal(who(b, p).connected, false);
  assert.deepEqual([b.summary.online, b.summary.playing, b.summary.reconnecting, b.summary.players], [2, 2, 1, 3]);
  assert.equal(tableOf(b, p).players.length, 3);
  await tab("t-" + p.name, G(9)); // the page is open again, the seat not taken yet
  b = await state((x) => who(x, p).connected);
  assert.equal(who(b, p).status, "reconnecting");
  assert.equal(b.summary.players, 3);
  await p.back();
  b = await state((x) => who(x, p).status === "playing");
  assert.deepEqual([b.summary.online, b.summary.playing, b.summary.reconnecting, b.summary.players], [3, 3, 0, 3]);
});

test("the answer holds only the allowed fields: no cards, codes, tokens, ids, emails", async () => {
  const ps = await h.table(4);
  await move(ps); await move(ps);
  await Promise.all(ps.map((p, i) => tab("t-" + p.name, G(20 + i))));
  h.profiles = { [h.ids["t-" + ps[0].name]]: { name: "someone@example.test", icon: "🦊", email: "x@example.test", balance: 5 } };
  const { text, body } = await get();
  const keys = new Set();
  JSON.parse(text, (k, v) => { if (k && !/^\d+$/.test(k)) keys.add(k); return v; });
  assert.deepEqual([...keys].sort(), ["activeTables", "at", "category", "connected", "connectedSeconds", "fees", "guests", "icon", "id", "kent", "macung", "name",
    "online", "players", "playing", "reconnecting", "round", "roundSeconds", "seat", "seats", "status", "summary", "surrender", "table", "tables", "waiting", "waitingTables"]);
  const secrets = [ps[0].code, "@", "127.0.0.1", "t-admin", ...Object.values(h.ids), ...h.sockets.map((s) => s.id).filter(Boolean),
    ...ps.flatMap((p) => [p.token, "t-" + p.name, ...p.hand.map((c) => c.id)]), ...ps[0].state.discard.map((c) => c.id), "♠", "♥", "♦", "♣", "deck", "hand", "current", "dealer", "host"];
  for (const s of secrets) assert.ok(!text.includes(s), "leaked: " + s);
  assert.equal(body.tables[0].players.length, 4);
  // nothing about it on the public channels
  for (const p of ps) assert.ok(!p.events.some((e) => /admin|monitor/i.test(e.ev + JSON.stringify(e.data ?? null))));
});

test("names: one query for all, then from memory; Supabase down → names from the table", async () => {
  h.profileReads = [];
  const ps = await h.table(3);
  await get();
  const n = h.profileReads.length;
  assert.equal(n, 1); assert.equal(h.profileReads[0].length, 3);
  for (let i = 0; i < 5; i++) await get();
  assert.equal(h.profileReads.length, n);
  h.profilesDown = 500;
  const q = await h.join(ps[0].code);
  const b = await state((x) => who(x, q));
  assert.equal(who(b, q).icon, null);
  const m = h.profileReads.length;
  await get(); await get();
  assert.equal(h.profileReads.length, m, "a pause after an error");
});

// ── Without a server ──
test("ProfileCache: batches of 100, limited per refresh and in size, one load at a time", async () => {
  let t = 1, calls = [], down = false;
  const id = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const c = new ProfileCache({ key: "k", now: () => t, max: 600, fetchFn: async (u) => {
    if (down) throw new Error("down");
    const ids = /in\.\((.*)\)/.exec(u)[1].split(","); calls.push(ids.length);
    return { ok: true, json: async () => ids.map((x) => ({ id: x, name: "N", icon: "🦁" })) };
  } });
  const ids = Array.from({ length: 700 }, (_, i) => id(i));
  await Promise.all([c.ensure(ids), c.ensure(ids)]);
  assert.deepEqual(calls, [100, 100, 100, 100, 100]);
  await c.ensure(ids);
  assert.deepEqual(calls.slice(5), [100, 100]);
  assert.equal(c.rows.size, 600);
  calls = []; await c.ensure([id(699), "not-an-id", "x),id.gt.(0"]); assert.deepEqual(calls, []);
  t += 6 * 60000; await c.ensure([id(699)]); assert.deepEqual(calls, [1], "old names are read again");
  t += 6 * 60000; down = true; await c.ensure([id(699)]);
  assert.equal(c.get(id(699)).name, "N", "kept while Supabase is down");
});

test("cleanName", () => {
  assert.equal(cleanName(" Arta\u202e\n "), "Arta");
  for (const v of ["a@b.ch", "Une a@b.ch", "", "  ", null, 5]) assert.equal(cleanName(v), null);
});

test("an account at two tables is one player; the game data is not touched", async () => {
  const seat = (id, s, o) => ({ id, seat: s, userId: "u1", name: "Ana", hand: [{ id: "A♠_0" }], token: "tok", ...o });
  const room = (o) => ({ uid: o.uid, tableId: 1, players: [], pending: [], started: false, roundEnded: false, surrendered: new Set(), roundNum: 1, ...o });
  const rooms = { A: room({ uid: "a", players: [seat("s1", 0, { disconnected: true })] }), B: room({ uid: "b", started: true, dealAt: 1000, players: [seat("s2", 1)] }), C: room({ uid: "c" }) };
  const before = structuredClone(rooms);
  const m = createMonitoring({ rooms, presence: new Presence(), tables: [{ id: 1, surrender: 1, kent: 2, macung: 3 }], profiles: { ensure: async () => {}, get: () => null }, now: () => 61000 });
  const b = await m();
  assert.equal(b.players.length, 1);
  assert.equal(b.players[0].status, "playing");
  assert.deepEqual([b.summary.online, b.summary.playing, b.summary.tables], [1, 1, 2]);
  assert.equal(b.tables.find((t) => t.status === "playing").roundSeconds, 60);
  assert.deepEqual(rooms, before);
});

test("performance: 2000 accounts and 500 tables in one answer", async () => {
  const presence = new Presence({ maxPerAddress: 1e9 }); const rooms = {};
  for (let i = 0; i < 2000; i++) for (let k = 0; k < 2; k++) presence.add(`s${i}-${k}`, { userId: "u" + i, address: "a" });
  for (let i = 0; i < 300; i++) presence.add("g" + i, { address: "a" });
  for (let i = 0; i < 500; i++) rooms["R" + i] = { uid: "r" + i, tableId: 1 + (i % 5), started: i % 4 > 0, roundEnded: i % 4 === 3, surrendered: new Set(), roundNum: 3, dealAt: Date.now() - 5000, pending: [], readyVotes: new Set(),
    players: [0, 1, 2, 3].map((s) => ({ id: `x${i}-${s}`, seat: s, userId: "u" + (i * 4 + s), name: "Lojtari " + i, hand: Array(14).fill({ id: "A♠_0" }) })) };
  const m = createMonitoring({ rooms, presence, tables: [1, 2, 3, 4, 5].map((id) => ({ id, surrender: 1, kent: 2, macung: 3 })), profiles: { ensure: async () => {}, get: () => ({ name: "Lojtar", icon: "🦁" }) } });
  await m();
  const t0 = performance.now(); let b;
  for (let i = 0; i < 10; i++) b = await m();
  const ms = (performance.now() - t0) / 10, kb = JSON.stringify(b).length / 1024;
  console.log(`monitoring: 2000 players, 500 tables → ${ms.toFixed(1)} ms, ${kb.toFixed(0)} KB`);
  assert.deepEqual([b.summary.players, b.summary.guests, b.summary.tables], [2000, 300, 500]);
  assert.ok(ms < 250, ms + " ms");
});
