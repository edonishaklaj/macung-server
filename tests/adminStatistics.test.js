// Pika 100: GET /api/admin/stats/* — days and comparisons, cache, CSV, access.
// The formulas themselves are tested on PostgreSQL in the macung repository
// (supabase/tests/admin_statistics_test.sh). Test accounts only.
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, until } = require("./helpers/harness");
const { createStatistics, resolveRange, csvCell, toCsv } = require("../adminStatistics");

const at = (iso) => Date.parse(iso);
const R = (range, iso, extra) => { const r = resolveRange({ range, ...extra }, at(iso)); return [r.from, r.to, r.prevFrom, r.prevTo, r.cut]; };

test("periods: Zurich days and the period before", () => {
  const now = "2026-12-22T14:00:00Z";
  assert.deepEqual(R("today", now), ["2026-12-22", "2026-12-22", "2026-12-21", "2026-12-21", true]);
  assert.deepEqual(R("yesterday", now), ["2026-12-21", "2026-12-21", "2026-12-20", "2026-12-20", false]);
  assert.deepEqual(R("7d", now), ["2026-12-16", "2026-12-22", "2026-12-09", "2026-12-15", true]);
  assert.deepEqual(R("30d", now), ["2026-11-23", "2026-12-22", "2026-10-24", "2026-11-22", true]);
  assert.deepEqual(R("month", now), ["2026-12-01", "2026-12-22", "2026-11-01", "2026-11-22", true]);
  assert.deepEqual(R("lastMonth", now), ["2026-11-01", "2026-11-30", "2026-10-01", "2026-10-31", false]);
  assert.deepEqual(R("year", now), ["2026-01-01", "2026-12-22", "2025-01-01", "2025-12-22", true]);
  assert.deepEqual(R("all", now), [null, "2026-12-22", null, null, false]);
  assert.deepEqual(R("custom", now, { from: "2026-12-01", to: "2026-12-10" }), ["2026-12-01", "2026-12-10", "2026-11-21", "2026-11-30", false]);
});

test("periods: midnight in Zurich (winter and summer), short months, leap year, new year", () => {
  assert.equal(R("today", "2026-12-22T22:59:59Z")[0], "2026-12-22");
  assert.equal(R("today", "2026-12-22T23:00:00Z")[0], "2026-12-23");
  assert.equal(R("today", "2026-07-01T21:59:59Z")[0], "2026-07-01");
  assert.equal(R("today", "2026-07-01T22:00:00Z")[0], "2026-07-02");
  assert.equal(R("today", "2026-03-28T23:00:00Z")[0], "2026-03-29", "the day the clock changes");
  assert.equal(R("today", "2026-10-25T22:59:00Z")[0], "2026-10-25", "the 25-hour day");
  assert.deepEqual(R("month", "2027-03-31T10:00:00Z"), ["2027-03-01", "2027-03-31", "2027-02-01", "2027-02-28", false], "February is taken whole");
  assert.deepEqual(R("lastMonth", "2027-01-15T10:00:00Z"), ["2026-12-01", "2026-12-31", "2026-11-01", "2026-11-30", false]);
  assert.deepEqual(R("year", "2028-02-29T10:00:00Z"), ["2028-01-01", "2028-02-29", "2027-01-01", "2027-02-28", false]);
  assert.deepEqual(R("7d", "2026-10-28T10:00:00Z"), ["2026-10-22", "2026-10-28", "2026-10-15", "2026-10-21", true]);
});

test("periods: wrong input is refused", () => {
  const now = at("2026-12-22T14:00:00Z");
  for (const q of [{ range: "x" }, { range: ["7d", "30d"] }, { range: "custom" }, { range: "custom", from: "2026-12-10", to: "2026-12-01" },
    { range: "custom", from: "2026-12-01", to: "2026-12-23" }, { range: "custom", from: "2026-02-30", to: "2026-12-01" }, { range: "custom", from: "1990-01-01", to: "2026-12-01" },
    { range: "custom", from: "2026-12-01'; drop", to: "2026-12-02" }, { range: "custom", from: ["2026-12-01"], to: "2026-12-02" }, { range: "constructor" }])
    assert.throws(() => resolveRange(q, now), { code: "BAD_RANGE" }, JSON.stringify(q));
});

const answer = (over) => ({
  from: "2026-12-16", to: "2026-12-22", unit: "day", covered: true, partial: false, since: "2026-12-01T10:00:00Z",
  totals: { registrations: { value: 3, prev: 2 }, players: { value: 4, prev: 0 }, rounds: { value: 10, prev: 20 }, avgDuration: { value: 185.5, prev: null }, roundsPerPlayer: { value: 5.5, prev: null } },
  series: [{ d: "2026-12-16", registrations: 1, users: 5, players: null, rounds: null }, { d: "2026-12-17", registrations: 0, users: 5, players: 0, rounds: 0 }],
  hours: [[1, 9, 2]], tables: [{ id: 1, rounds: 3, avgPlayers: 2.5 }, { id: 5, rounds: 1, avgPlayers: 4 }], endings: { kent: 2, macung: 1, noClose: 1 }, actions: { surrenders: 2, left: 0 },
  returning: { new: 1, returning: 3 }, retention: { d1: { eligible: 3, kept: 1 }, d7: null, d30: null },
  chips: { total: 1750050, mean: 250000, median: 100000, won: 2300, lost: 2400, bonuses: { count: 2, amount: 25000, partial: true }, rewards: null, cardBacks: { count: 1, amount: 500000 }, offlineDesigns: { count: 1, amount: 7500 } },
  rankings: { active: [{ id: "00000000-0000-4000-8000-000000000009", name: "=HYPERLINK(\"http://x\";\"a\")", icon: "🦁", rounds: 3, wins: 2 }, { id: "x", name: "kush@example.test", icon: "<img>", rounds: 1, wins: 0 }], wins: [], winRate: null, chips: [{ id: "x", name: "+41 79", icon: null, balance: 12345 }], reports: [] }, ...over });
function fake(reply = () => ({ status: 200, body: answer() })) {
  const calls = [], reports = [];
  const c = { t: at("2026-12-22T14:00:00Z"), calls, reports };
  c.s = createStatistics({ key: "service-secret", recording: true, now: () => c.t, report: (...a) => reports.push(a),
    fetchFn: async (url, o) => { calls.push({ fn: url.split("/").pop(), body: JSON.parse(o.body) }); const r = await reply(calls.length); return { ok: r.status === 200, status: r.status, json: async () => r.body }; } });
  return c;
}

test("cache: 60 s / 120 s / 300 s, refresh at most every 10 s, one question at a time, errors not kept", async () => {
  const c = fake();
  await Promise.all([c.s.period({ range: "7d" }), c.s.period({ range: "7d" }, true), c.s.period({})]);
  assert.equal(c.calls.length, 1);
  assert.deepEqual(c.calls[0].body, { p_from: "2026-12-16", p_to: "2026-12-22", p_prev_from: "2026-12-09", p_prev_to: "2026-12-15", p_prev_cut: true, p_recording: true });
  c.t += 9000; await c.s.period({ range: "7d" }, true); assert.equal(c.calls.length, 1);
  c.t += 2000; await c.s.period({ range: "7d" }, true); assert.equal(c.calls.length, 2);
  c.t += 119000; await c.s.period({ range: "7d" }); assert.equal(c.calls.length, 2);
  c.t += 2000; await c.s.period({ range: "7d" }); assert.equal(c.calls.length, 3);
  await c.s.period({ range: "yesterday" }); c.t += 299000; await c.s.period({ range: "yesterday" }); assert.equal(c.calls.length, 4);
  c.t += 2000; await c.s.period({ range: "yesterday" }); assert.equal(c.calls.length, 5);
  await c.s.overview(); c.t += 59000; await c.s.overview(); assert.equal(c.calls.length, 6);
  c.t += 2000; await c.s.overview(); assert.equal(c.calls.length, 7);
  let ok = false;
  const e = fake(() => (ok ? { status: 200, body: answer() } : { status: 500 }));
  await assert.rejects(e.s.period({}), { status: 503, code: "UNAVAILABLE" });
  ok = true; await e.s.period({}); assert.equal(e.calls.length, 2);
  assert.ok(!JSON.stringify(e.reports).includes("service-secret"));
  await assert.rejects(fake(() => ({ status: 404 })).s.period({}), { status: 501, code: "NOT_INSTALLED" });
  await assert.rejects(fake(() => { throw new Error("x"); }).s.period({}), { status: 503 });
  await assert.rejects(createStatistics({ key: "" }).overview(), { status: 503 });
});

test("the next Zurich day is another period, not the cached one", async () => {
  const c = fake();
  c.t = at("2026-12-22T22:59:30Z"); await c.s.period({ range: "today" });
  c.t += 60000; await c.s.period({ range: "today" });
  assert.deepEqual(c.calls.map((x) => x.body.p_from), ["2026-12-22", "2026-12-23"]);
});

test("overview: yesterday's numbers are never shown after midnight in Zurich (winter, summer, clock changes)", async () => {
  // [just before midnight, just after] in UTC
  for (const [before, after] of [["2026-12-22T22:59:59.500Z", "2026-12-22T23:00:00Z"], ["2026-07-01T21:59:59.500Z", "2026-07-01T22:00:00Z"],
    ["2026-03-28T22:59:59.500Z", "2026-03-28T23:00:00Z"], ["2026-03-29T21:59:59.500Z", "2026-03-29T22:00:00Z"],
    ["2026-10-25T22:59:59.500Z", "2026-10-25T23:00:00Z"], ["2026-12-31T22:59:59.500Z", "2026-12-31T23:00:00Z"]]) {
    const c = fake((n) => ({ status: 200, body: { users: n } }));
    c.t = at(before) - 1000; assert.equal((await c.s.overview()).users, 1);
    c.t = at(before); assert.equal((await c.s.overview()).users, 1, "the same day: cached");
    c.t = at(after); assert.equal((await c.s.overview()).users, 2, before + ": the new day is asked again");
    c.t += 59000; assert.equal((await c.s.overview()).users, 2, "and cached for 60 s as before");
  }
  // midnight in UTC is not midnight in Zurich
  const u = fake((n) => ({ status: 200, body: { users: n } }));
  u.t = at("2026-12-22T23:59:50Z"); await u.s.overview();
  u.t = at("2026-12-23T00:00:10Z"); assert.equal((await u.s.overview()).users, 1);
});

test("overview: a slow answer that was asked before midnight is not given to a request after it", async () => {
  const go = [];
  const c = fake((n) => new Promise((ok) => go.push(() => ok({ status: 200, body: { users: n } }))));
  c.t = at("2026-12-22T22:59:59Z"); const old = c.s.overview();
  c.t = at("2026-12-22T23:00:01Z"); const fresh = c.s.overview();
  await until(() => go.length === 2);
  go[1](); assert.equal((await fresh).users, 2);
  go[0](); assert.equal((await old).users, 1);
  assert.equal((await c.s.overview()).users, 2, "the late answer did not replace the new day");
  assert.equal(c.calls.length, 2);
});

test("CSV: formulas are defused, separators and quotes kept, real numbers stay numbers", () => {
  for (const v of ["=1+1", "+1", "-1", "@x", "  =1", "\t=1", "\u00a0=1", "|cmd", "%x", "＝1", "\r=1"]) assert.match(csvCell(v), /^"?'/, JSON.stringify(v));
  assert.equal(csvCell("Besa"), "Besa");
  assert.equal(csvCell('a;"b"'), '"a;""b"""');
  assert.equal(csvCell("a\nb"), '"a\nb"');
  assert.equal(csvCell(-5.5), "-5.5"); assert.equal(csvCell(null), ""); assert.equal(csvCell(NaN), "");
  assert.equal(toCsv([["ë", 1]]), "\ufeffë;1\r\n");
});

test("CSV: every section, the period in it, no ids or e-mails, missing data in words", async () => {
  const c = fake(), get = (section) => c.s.exportCsv({ section, range: "7d" });
  const sum = await get("summary");
  assert.equal(sum.filename, "macung-permbledhja-2026-12-16-2026-12-22.csv");
  for (const l of ["Periudha;2026-12-16 deri 2026-12-22 (Europe/Zurich)", "Raunde të përfunduara;10;20;-50", "Lojtarë aktivë;4;0;", "Retention D1 %;33.3;;;1 nga 3",
    "Retention D7 %;Nuk ka të dhëna të mjaftueshme", "Chips online në llogari (tani);17500.5", 'Bonuse ditore (të krijuara);250;;;"2 herë, jo gjithë periudha"',
    "Shpërblime (të krijuara);Nuk ka të dhëna të mjaftueshme", '"Pamje tavoline, chips OFFLINE";7500']) assert.ok(sum.csv.includes(l), l + "\n" + sum.csv);
  assert.match((await get("days")).csv, /2026-12-16;1;5;Nuk ka të dhëna të mjaftueshme;Nuk ka të dhëna të mjaftueshme\r\n2026-12-17;0;5;0;0/);
  assert.match((await get("hours")).csv, /E hënë;09:00;2/);
  assert.match((await get("tables")).csv, /Bronze;3;75;2.5\r\nElite;1;25;4/);
  const pl = (await get("players")).csv;
  assert.ok(pl.includes(`"'=HYPERLINK(""http://x"";""a"")"`), pl);
  assert.ok(pl.includes("'+41 79") && pl.includes("123.45") && pl.includes("Pa emër"));
  assert.doesNotMatch(pl, /@|00000000-|<img/);
  assert.equal(c.calls.length, 1, "the export uses the same answer as the page");
  for (const s of [undefined, "x", "constructor", "__proto__"]) await assert.rejects(get(s), { status: 400 });
  const none = fake(() => ({ status: 200, body: answer({ covered: false, since: null, hours: null, tables: null, endings: null, actions: null, returning: null,
    totals: { registrations: { value: 0, prev: null }, players: null, rounds: null, avgDuration: null, roundsPerPlayer: null },
    chips: { total: 0, mean: null, median: null, won: null, lost: null, bonuses: null, rewards: null, cardBacks: null, offlineDesigns: null },
    rankings: { active: null, wins: null, winRate: null, chips: [], reports: [] } }) }));
  for (const s of ["summary", "days", "hours", "tables", "players"]) assert.ok((await none.s.exportCsv({ section: s })).csv.includes("Nuk ka të dhëna"), s);
});

// ── The real server ─────────────────────────────────────────────────────────
const ADMIN = "00000000-0000-4000-8000-000000000001";
const h = harness({ ADMIN_USER_ID: ADMIN, ADMIN_RATE_MAX: "1000" });
const get = async (path, token = "t-admin", method = "GET") => {
  const res = await fetch(h.URL + path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: res.status, body: await res.json(), cache: res.headers.get("cache-control") };
};
test("server: administrator only, GET only, nothing written, the game unaffected", async (t) => {
  await h.start(); t.after(() => h.stop());
  h.answers = { macung_admin_stats_overview: () => ({ users: 5 }), macung_admin_stats_period: () => answer() };
  const paths = ["/api/admin/stats/overview", "/api/admin/stats/period?range=7d", "/api/admin/stats/export?section=days&range=7d"];
  assert.equal((await get("/api/admin/me")).status, 200); // the first account is the administrator
  for (const p of paths) {
    assert.equal((await get(p, null)).status, 401);
    assert.equal((await get(p, "bad")).status, 401);
    assert.equal((await get(p, "anon-x")).status, 401);
    assert.deepEqual((await get(p, "t-player")).body, { error: "FORBIDDEN" });
  }
  assert.equal(h.rpc.length, 0, "refused requests never reach the database");
  for (const p of paths) { const r = await get(p); assert.equal(r.status, 200, p); assert.equal(r.cache, "no-store"); }
  for (const m of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal((await get(paths[0], "t-admin", m)).status, 404);
  assert.equal((await get("/api/admin/stats/period?range=nope")).status, 400);
  assert.deepEqual([...new Set(h.rpc.map((x) => x.fn))].sort(), ["macung_admin_stats_overview", "macung_admin_stats_period"]);
  assert.ok(h.rpc.every((x) => x.body.p_recording === false), "GAME_HISTORY is off here");
  const ps = await h.table(2);
  const chips = JSON.stringify(h.balances);
  await get(paths[1] + "&fresh=1");
  await until(() => ps.every((p) => p.state));
  assert.equal(JSON.stringify(h.balances), chips);
  assert.ok(!ps.some((p) => JSON.stringify(p.events).includes("rankings")));
});
