// Pika 99: suspensions in the game and the administrator's routes, on the real
// server (child process) with a fake Supabase. Test accounts only. The SQL
// itself is tested in the site's repository (admin_moderation_test.sh).
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { harness, until, wait, cur, move, surrenderAll } = require("./helpers/harness");
const { suspendedAnswer, timeLeft, createSuspensions } = require("../suspensions");

const ADMIN = "00000000-0000-4000-8000-000000000001", OTHER = "00000000-0000-4000-8000-0000000000aa";
const ENV = { ADMIN_USER_ID: ADMIN, ADMIN_RATE_MAX: "100000", ADMIN_RATE_MAX_TOTAL: "100000", REMATCH_MS: "1500", CHIPS_RETRY_MS: "10" };
const h = harness({ ...ENV, ADMIN_MODERATION: "1", ADMIN_ACTION_MAX: "100000" });
let ip = 0;
async function api(path, body, { token = "t-admin", base = h.URL, raw } = {}) {
  const res = await fetch(base + "/api/admin" + path, { method: body || raw ? "POST" : "GET", body: raw ?? (body ? JSON.stringify(body) : undefined),
    headers: { "x-forwarded-for": `10.2.${++ip >> 8}.${ip & 255}`, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const rid = () => crypto.randomUUID();
const idOf = (p) => h.ids["t-" + p.name];
const suspend = (p, o = {}) => { h.sanctions[idOf(p)] = { category: "cheating", until: Date.now() + 3600e3, ...o }; };
const calls = (fn) => h.rpc.filter((c) => c.fn === fn);
const M = { requestId: rid(), category: "cheating", reason: "arsye private", seconds: 3600 };
async function enter(p, ev, extra = {}) {
  const r = await p.emit(ev, { playerName: p.name, tableId: 1, accessToken: "t-" + p.name, ...extra });
  if (!r.error) Object.assign(p, { code: r.code, token: r.token, seat: r.seat });
  return r;
}
async function known(name) { const p = h.player(name); await enter(p, "createRoom"); p.s.emit("leaveRoom", {}); await wait(30); return p; }

test.before(async () => { await h.start(); assert.equal((await api("/me")).status, 200); });
test.after(() => h.stop());
test.afterEach(() => { h.sanctions = {}; h.hook = null; h.answers = undefined; h.authDown = null; for (const s of h.sockets.splice(0)) { s.emit("leaveRoom", {}); s.close(); } });

test("suspended: no create, join or find, on any device; the message has the reason and the end, nothing private", async () => {
  const p = await known("Bllok1"), host = h.player("Host1");
  const room = await enter(host, "createRoom");
  suspend(p, { until: Date.now() + 26 * 3600e3 });
  const other = h.player("Bllok1"); // another device, same account
  for (const [who, ev, extra] of [[p, "createRoom"], [p, "findRoom"], [p, "joinRoom", { code: room.code }], [other, "createRoom"], [other, "joinRoom", { code: room.code }]]) {
    const r = await enter(who, ev, extra);
    assert.equal(r.code, "SUSPENDED", ev);
    assert.match(r.error, /pezulluar.*mashtrim gjatë lojës.*Përfundon pas 1 ditë.*kundër kompjuterit/);
    assert.ok(Math.abs(r.until - Date.now() - 26 * 3600e3) < 5000);
    assert.deepEqual(Object.keys(r).sort(), ["category", "code", "error", "until"]);
  }
  assert.equal(host.room.players.length, 1);
  suspend(p, { until: null });
  assert.equal((await enter(p, "createRoom")).until, null);
  suspend(p, { until: Date.now() + 150 }); // it ends by the clock alone
  assert.equal((await enter(p, "findRoom")).code, "SUSPENDED");
  await wait(200);
  assert.ok((await enter(p, "findRoom")).token);
});

test("suspended during a round: the round, a reconnect and the payment as always; then no rematch, no new round, no way back", async () => {
  const ps = await h.table(3); const [a, b, c] = ps; const chips = h.total();
  await move(ps);
  suspend(b);
  h.answers = { macung_admin_suspend: () => ({ ok: true }) };
  assert.equal((await api(`/users/${idOf(b)}/suspend`, { ...M, requestId: rid() })).status, 200);
  await wait(80);
  assert.equal(b.saw("gameEnded").length, 0, "the round goes on");
  b.drop(); await until(() => a.saw("playerOffline").length);
  assert.equal((await b.back()).error, undefined, "reconnect in the round");
  assert.equal((await b.refresh()).error, undefined, "page refresh in the round");
  await until(() => b.hand.length >= 14);
  await surrenderAll(ps, a);
  await until(() => a.saw("paymentsSettled").length);
  assert.equal(h.total(), chips, "no chips made or lost");
  assert.equal(h.balanceOf(b), 10000 - 50, "only the normal surrender fee");
  assert.equal(calls("debit_online_chips").filter((x) => x.body.p_user === idOf(b)).length, 1);
  const no = await b.emit("rematchAccept", { code: b.code });
  assert.equal(no.code, "SUSPENDED");
  assert.equal((await b.emit("newRound", { code: b.code })).code, "SUSPENDED", "the older event");
  b.drop(); await wait(50);
  assert.equal((await b.back()).code, "SUSPENDED", "between rounds there is nothing to finish");
  for (const p of [a, c]) assert.equal((await p.emit("rematchAccept", { code: p.code })).ok, true);
  await until(() => a.state.roundNum === 2 && c.state.roundNum === 2);
  assert.deepEqual(Object.keys(a.state.players ?? {}).length, 2);
  assert.equal((await b.rejoin()).error, "Nuk je më në këtë dhomë");
  assert.equal(h.total(), chips);
});

test("suspended after accepting the rematch, or waiting for the next round: no cards", async () => {
  const ps = await h.table(2); const [a, b] = ps;
  const q = await h.join(a.code);
  assert.equal(q.pending, true);
  await move(ps); await surrenderAll(ps, a);
  assert.equal((await b.emit("rematchAccept", { code: b.code })).ok, true);
  suspend(b); suspend(q);
  assert.equal((await a.emit("rematchAccept", { code: a.code })).ok, true);
  await until(() => b.saw("gameEnded").length && q.saw("gameEnded").length && a.saw("rematchAlone").length);
  assert.equal(b.saw("gameEnded")[0].data.suspended.category, "cheating");
  assert.match(b.saw("gameEnded")[0].data.message, /pezulluar/);
  assert.equal(q.hand.length, 0);
  assert.equal(a.state.roundNum, 1);
});

test("suspended in a room that has not started: the place is freed at once, and the start checks again", async () => {
  const [a, b, c] = ["W1", "W2", "W3"].map((n) => h.player(n));
  await enter(a, "createRoom"); await enter(b, "joinRoom", { code: a.code }); await enter(c, "joinRoom", { code: a.code });
  h.answers = { macung_admin_suspend: () => ({ ok: true }) };
  suspend(b);
  await api(`/users/${idOf(b)}/suspend`, { ...M, requestId: rid() });
  await until(() => b.saw("gameEnded").length && a.room.players.length === 2);
  suspend(c); // nobody told the game: only the check before the deal
  a.s.emit("startGame", { code: a.code }); a.s.emit("startGame", { code: a.code });
  await until(() => c.saw("gameEnded").length);
  await wait(100);
  assert.equal(a.hand.length, 0, "alone: no game");
  const d = h.player("W4"); await enter(d, "joinRoom", { code: a.code });
  a.s.emit("startGame", { code: a.code }); a.s.emit("startGame", { code: a.code });
  await until(() => a.hand.length === 15 && d.hand.length === 14);
  assert.equal(a.state.roundNum, 1);
});

test("a suspended host: another player gets the room", async () => {
  const [a, b, c] = ["H1", "H2", "H3"].map((n) => h.player(n));
  await enter(a, "createRoom"); await enter(b, "joinRoom", { code: a.code }); await enter(c, "joinRoom", { code: a.code });
  suspend(a);
  a.s.emit("startGame", { code: a.code });
  await until(() => a.saw("gameEnded").length && b.room.players.length === 2);
  assert.equal(b.hand.length, 0);
  assert.ok([b.seat, c.seat].includes(b.room.host));
});

test("suspensions cannot be read: no new game, but a round goes on", async () => {
  const ps = await h.table(2); await move(ps);
  h.hook = (fn) => (fn === "macung_active_sanctions" ? { status: 500 } : null);
  ps[1].drop(); await until(() => ps[0].saw("playerOffline").length);
  assert.equal((await ps[1].back()).error, undefined);
  const p = h.player("Db1");
  assert.equal((await enter(p, "createRoom")).code, "AUTH_UNAVAILABLE");
  h.hook = null;
  const q = h.player("Db2"); await enter(p, "createRoom"); await enter(q, "joinRoom", { code: p.code });
  h.hook = (fn) => (fn === "macung_active_sanctions" ? { status: 500 } : null);
  p.s.emit("startGame", { code: p.code });
  await until(() => p.saw("startRefused").length);
  assert.equal(p.hand.length, 0);
});

test("suspensions cannot be read: no way back while waiting or between rounds, the round itself always", async () => {
  const down = (fn) => (fn === "macung_active_sanctions" ? { status: 500 } : null);
  // a room that has not started
  const w = h.player("Rj1"), w2 = h.player("Rj2");
  await enter(w, "createRoom"); await enter(w2, "joinRoom", { code: w.code });
  // (a dropped connection gives this seat up at once, so the page comes back
  // while the server still has the old connection)
  const tab = h.player("Rj2"); Object.assign(tab, { code: w2.code, token: w2.token });
  h.hook = down;
  assert.equal((await tab.rejoin()).code, "AUTH_UNAVAILABLE", "not started");
  assert.equal(w2.saw("sessionTaken").length, 0, "the seat stays with the old connection");
  h.hook = null;
  assert.equal((await tab.rejoin()).error, undefined, "the next try works");

  const ps = await h.table(2); const [a, b] = ps; const two = h.total();
  const q = await h.join(a.code);
  assert.equal(q.pending, true);
  const chips = h.total(); // with the new account of the third player
  assert.equal(chips, two + 10000);
  await move(ps);
  h.hook = down;
  // waiting for the next round: refused, also after a page refresh, and nothing about the game is sent
  q.drop(); await until(() => a.saw("playerOffline").length);
  const states = q.saw("gameUpdate").length;
  assert.equal((await q.back()).code, "AUTH_UNAVAILABLE", "waiting for the next round");
  assert.equal((await q.refresh()).code, "AUTH_UNAVAILABLE", "waiting, page refresh");
  assert.equal(q.saw("gameUpdate").length, states);
  // in the round: reconnect, refresh, the end and the payment as always
  b.drop(); await until(() => a.saw("playerOffline").length > 1);
  assert.equal((await b.back()).error, undefined, "reconnect in the round");
  assert.equal((await b.refresh()).error, undefined, "page refresh in the round");
  await until(() => b.hand.length >= 14);
  await surrenderAll(ps, a);
  await until(() => a.saw("paymentsSettled").length);
  assert.equal(h.total(), chips, "no chips made or lost");
  // between rounds
  b.drop(); await wait(50);
  assert.equal((await b.back()).code, "AUTH_UNAVAILABLE", "between rounds");
  h.hook = null;
  assert.equal((await b.rejoin()).error, undefined, "readable again: back at the table");
  assert.equal(h.total(), chips);
});

test("routes: only the administrator; the account is checked for every request", async () => {
  const paths = [["/users/search", {}], [`/users/${OTHER}`], [`/users/${OTHER}/games`], ["/sanctions"], ["/reports"], ["/reports/1"], ["/audit"],
    [`/users/${OTHER}/suspend`, M], [`/users/${OTHER}/unsuspend`, { requestId: rid(), reason: "abc" }], ["/reports/1", { requestId: rid(), note: "abc" }]];
  const asked = () => h.rpc.filter((c) => c.fn.startsWith("macung_admin")).length, n = asked();
  for (const [path, body] of paths) {
    assert.equal((await api(path, body, { token: null })).status, 401, path);
    assert.equal((await api(path, body, { token: "anon-x" })).status, 401, path);
    assert.equal((await api(path, body, { token: "t-player" })).status, 403, path);
    h.authDown = 503; assert.equal((await api(path, body)).status, 503, path);
    h.authDown = 401; assert.equal((await api(path, body)).status, 401, path);
    h.authDown = null;
  }
  assert.equal(asked(), n, "the database is not asked");
});

test("actions: strict input, the administrator's id from the session, database refusals", async () => {
  const path = `/users/${OTHER}/suspend`; const n = h.rpc.length;
  for (const b of [{ ...M, seconds: undefined }, { ...M, seconds: 60 }, { ...M, seconds: 3600.5 }, { ...M, seconds: "3600" }, { ...M, seconds: 1e9 }, { ...M, reason: "  a " }, { ...M, reason: "x".repeat(1001) }, { ...M, reason: undefined },
    { ...M, category: "x" }, { ...M, category: "constructor" }, { ...M, requestId: "1" }, { ...M, admin: OTHER }, { ...M, p_admin: OTHER }, { ...M, reportId: -1 }, []]) assert.equal((await api(path, b)).status, 400, JSON.stringify(b).slice(0, 80));
  assert.equal((await api(path, null, { raw: "{broken" })).status, 400);
  for (const p of ["/users/abc/suspend", `/users/${OTHER.toUpperCase()}/suspend`]) assert.equal((await api(p, M)).status, 400);
  for (const b of [{ requestId: rid(), status: "resolved" }, { requestId: rid(), status: "x", from: "open" }, { requestId: rid(), note: 5 }]) assert.equal((await api("/reports/1", b)).status, 400);
  for (const p of ["/reports?status=x", "/reports?page=0", "/reports?page=1&page=2", "/reports?x=1", "/audit?target=1", "/reports/0", "/sanctions?state=x"]) assert.equal((await api(p)).status, 400, p);
  for (const b of [{}, { status: "all", sort: "balance", desc: true }, { status: "all", sort: "chips", desc: "true" }]) assert.equal((await api("/users/search", b)).status, 400);
  assert.equal(h.rpc.length, n);

  let out; h.answers = Object.fromEntries(["suspend", "unsuspend", "report_update"].map((k) => ["macung_admin_" + k, () => out]));
  out = { ok: true };
  assert.deepEqual((await api(path, { ...M, reason: "  arsye\u0000 private " })).body, { ok: true });
  assert.deepEqual(h.rpc.at(-1).body.p_users ? h.rpc.at(-2).body : h.rpc.at(-1).body, { p_admin: ADMIN, p_user: OTHER, p_category: "cheating", p_reason: "arsye private", p_seconds: 3600, p_forever: false, p_report: null, p_request: M.requestId });
  await api(path, { ...M, seconds: null });
  assert.equal(calls("macung_admin_suspend").at(-1).body.p_forever, true);
  await api("/reports/7", { requestId: rid(), from: "open", status: "resolved", note: "shënim" });
  assert.deepEqual({ ...calls("macung_admin_report_update").at(-1).body, p_request: 0 }, { p_admin: ADMIN, p_report: 7, p_from: "open", p_status: "resolved", p_note: "shënim", p_request: 0 });
  for (const [error, status] of [["SELF", 409], ["ALREADY_SUSPENDED", 409], ["CONFLICT", 409], ["NOT_FOUND", 404], ["BAD_DURATION", 400]]) {
    out = { error }; const r = await api(path, M);
    assert.deepEqual([r.status, r.body], [status, { error }]);
  }
  for (const x of [{ error: "secret detail" }, { error: "toString" }, null, true]) { out = x; assert.deepEqual((await api(path, M)).body, { error: "UNAVAILABLE" }); }
  h.hook = (fn) => (fn === "macung_admin_suspend" ? { status: 400 } : null);
  assert.deepEqual((await api(path, M)).body, { error: "UNAVAILABLE" });
  assert.ok(!h.logs.join("\n").match(/arsye|shënim/), "what was typed is never in the log");
});

test("lists: one page from the database, online from the server, an email typed as a name is hidden", async () => {
  const seen = []; const rows = [{ id: OTHER, name: "x@y.test", icon: null }, { id: ADMIN, name: "Admini", icon: "🦁" }];
  h.answers = { macung_admin_users: (b) => { seen.push(b); return { total: 60, rows }; }, macung_admin_user: (b) => (b.p_user === ADMIN ? { id: ADMIN, name: "A", email: "a@example.test", games: {}, audit: {} } : null), macung_admin_reports: (b) => { seen.push(b); return { total: 0, rows: [], counts: {} }; } };
  const r = await api("/users/search", { search: " Ana ", status: "all", sort: "chips", desc: true, page: 3 });
  assert.deepEqual([r.body.total, r.body.page, r.body.pageSize, r.body.rows[0].name, r.body.rows[0].online], [60, 3, 25, null, false]);
  assert.deepEqual({ ...seen[0], p_online: 0 }, { p_search: "Ana", p_status: "all", p_sort: "chips", p_desc: true, p_limit: 25, p_offset: 50, p_online: 0 });
  assert.equal(r.headers.get("cache-control"), "no-store");
  const u = await api(`/users/${ADMIN}`);
  assert.equal(u.body.self, true); assert.equal(u.body.email, "a@example.test");
  assert.equal((await api(`/users/${OTHER}`)).status, 404);
  await api(`/reports?status=open&target=${OTHER}&page=2`);
  assert.deepEqual(seen.at(-1), { p_status: "open", p_target: OTHER, p_limit: 25, p_offset: 25 });
  h.answers.macung_admin_users = () => true;
  assert.equal((await api("/users/search", { status: "all", sort: "chips", desc: true })).status, 503, "an unexpected answer is not data");
});

test("the audit log can only be read; no route changes chips, roles, passwords or deletes", async () => {
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) for (const p of ["/audit", "/audit/1", "/sanctions", `/users/${OTHER}`, `/users/${OTHER}/chips`, `/users/${OTHER}/role`, `/users/${OTHER}/password`]) {
    const res = await fetch(h.URL + "/api/admin" + p, { method, body: "{}", headers: { "x-forwarded-for": `10.3.0.${++ip % 250}`, "Content-Type": "application/json", Authorization: "Bearer t-admin" } });
    assert.equal(res.status, 404, `${method} ${p}`);
  }
});

test("too many actions: 429, reading goes on", async () => {
  const g = harness({ ...ENV, ADMIN_MODERATION: "1", ADMIN_ACTION_MAX: "2" });
  await g.start();
  try {
    await api("/me", null, { base: g.URL });
    g.answers = { macung_admin_suspend: () => ({ ok: true }), macung_admin_sanctions: () => ({ total: 0, rows: [] }) };
    const go = () => api(`/users/${OTHER}/suspend`, M, { base: g.URL });
    assert.deepEqual([(await go()).status, (await go()).status], [200, 200]);
    const r = await go();
    assert.equal(r.status, 429); assert.ok(r.body.retryAfter > 0);
    assert.equal((await api("/sanctions", null, { base: g.URL })).status, 200);
  } finally { g.stop(); }
});

test("without ADMIN_MODERATION=1 (before the migration): closed, and the game asks nothing", async () => {
  const g = harness(ENV);
  await g.start();
  try {
    await api("/me", null, { base: g.URL });
    for (const [p, b] of [["/users/search", {}], ["/reports"], ["/audit"], [`/users/${OTHER}/suspend`, M]]) {
      const r = await api(p, b, { base: g.URL });
      assert.deepEqual([r.status, r.body], [503, { error: "NOT_ENABLED" }]);
    }
    const ps = await g.table(2); await move(ps); await surrenderAll(ps, ps[0]);
    for (const p of ps) assert.equal((await p.emit("rematchAccept", { code: p.code })).ok, true);
    await until(() => ps[0].state.roundNum === 2);
    assert.equal(g.rpc.filter((c) => /sanction|admin/.test(c.fn)).length, 0);
  } finally { g.stop(); }
});

test("the text for the player: time left, unknown reason, nothing else", async () => {
  assert.deepEqual([30, 3600, 5400, 86400, 86400 * 3 + 7200].map(timeLeft), ["1 min", "1 orë", "1 orë e 30 min", "1 ditë", "3 ditë e 2 orë"]);
  const a = suspendedAnswer({ category: "x", secondsLeft: null, reason: "private" }, 0);
  assert.equal(a.category, "other"); assert.equal(a.until, null); assert.doesNotMatch(JSON.stringify(a), /private/);
  const s = createSuspensions({ enabled: true, fetchFn: async () => { throw new Error("x"); } });
  assert.deepEqual(await s.of(OTHER), { ok: false, answer: null });
});

test("online means the same in the live panel, the user list and the profile: page open or seat connected, each account once", async () => {
  let asked = [];
  const rows = () => Object.values(h.ids).map((id) => ({ id, name: "N", icon: null }));
  h.answers = { macung_admin_users: (b) => { asked = b.p_online; return { total: 1, rows: rows() }; }, macung_admin_user: (b) => ({ id: b.p_user, name: "N", games: {}, audit: {} }) };
  const views = async (id) => {
    const live = (await api("/monitoring")).body, list = (await api("/users/search", { status: "all", sort: "chips", desc: true })).body.rows;
    assert.equal(live.summary.online, asked.length, "both views count the same accounts");
    assert.equal(new Set(asked).size, asked.length);
    assert.equal(list.filter((u) => u.online).length, live.summary.online);
    assert.equal((await api(`/users/${id}`)).body.online, asked.includes(id));
    return asked.includes(id);
  };
  const { io } = require("socket.io-client");
  const tab = async (name) => {
    const s = io(h.URL + "/presence", { auth: { token: "t-" + name }, transports: ["websocket"], forceNew: true });
    h.sockets.push(s); await new Promise((r) => s.once("online", r)); return s;
  };
  // at a table, page in the background: only the game connection is left
  const [a, b] = await h.table(2);
  assert.equal(await views(idOf(a)), true);
  // the same account also with two open tabs is still one
  const tabs = [await tab(a.name), await tab(a.name)];
  const before = asked.length;
  assert.equal(await views(idOf(a)), true);
  assert.equal(asked.length, before);
  // connection lost: the seat is kept, but the account is not online
  for (const s of tabs) s.close();
  a.drop();
  await until(() => b.saw("playerOffline").length);
  await wait(50);
  assert.equal(await views(idOf(a)), false);
  assert.equal(await views(idOf(b)), true);
});
