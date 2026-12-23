// The whole way of an online round: real server → every migration on a real,
// throwaway PostgreSQL → what the player's profile, public profile, history and
// the administrator's panel show. Local only, no real account:
//   PGURL=postgres://postgres@localhost:5432/postgres MACUNG=../macung node tools/history/check.js
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs"), path = require("path");
const { harness, wait, until, cur, move } = require("../../tests/helpers/harness");
const { createStatistics } = require("../../adminStatistics");

const PGURL = process.env.PGURL || "", SUPA = path.join(process.env.MACUNG || "../macung", "supabase");
if (!/@(localhost|127\.0\.0\.1)[:/]/.test(PGURL)) throw new Error("only a local test Postgres");
const DB = `history_${process.pid}`, own = PGURL.replace(/\/[^/]*$/, "/" + DB);
const run = (url, args) => execFileSync("psql", [url, "-v", "ON_ERROR_STOP=1", "-qAt", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sql = (q) => run(own, ["-c", q]);
const lit = (v) => (v === null || v === undefined ? "null" : typeof v === "number" || typeof v === "boolean" ? String(v) : `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`);
const rpc = (fn, body, who = "set role service_role") => { const o = run(own, ["-c", who, "-c", `select to_json(public.${fn}(${Object.entries(body).map(([k, v]) => `${k} => ${lit(v)}`).join(", ")}))`]); return o ? JSON.parse(o) : null; };
const ok = (t) => console.log("ok:", t);

(async () => {
  run(PGURL, ["-c", `create database ${DB}`]);
  const h = harness({ GAME_HISTORY: "1" }, { nodeArgs: ["--require", path.join(__dirname, "..", "..", "tests", "helpers", "anyHandWins.js")] });
  try {
    const mig = path.join(SUPA, "migrations");
    run(own, ["tests/stub.sql", "tests/baseline.sql"].map((f) => path.join(SUPA, f)).concat(fs.readdirSync(mig).sort().map((f) => path.join(mig, f))).flatMap((f) => ["-f", f]));
    sql(`insert into auth.users(id) select ('00000000-0000-4000-8000-' || lpad(g::text,12,'0'))::uuid from generate_series(1,40) g;
      insert into public.profiles(id,name,balance,created_at) select ('00000000-0000-4000-8000-' || lpad(g::text,12,'0'))::uuid, 'T'||g, 10000, now() - interval '400 days' from generate_series(1,40) g`);
    const real = (fn) => (b) => rpc(fn, b);
    h.answers = Object.fromEntries(["debit_online_chips", "apply_online_chips", "record_online_round", "macung_record_game"].map((f) => [f, real(f)]));
    await h.start();
    const id = (p) => h.ids["t-" + p.name];
    const rows = (game) => JSON.parse(sql(`select coalesce(json_agg(t order by chips_delta desc, user_id),'[]') from public.macung_game_history t ${game ? `where game_id='${game}'` : ""}`));
    const games = () => Number(sql("select count(distinct game_id) from public.macung_game_history"));
    const saved = (n) => until(() => h.rpc.filter((x) => x.fn === "macung_record_game").length === n);
    const win = async (ps, type) => { const p = cur(ps); if (p.state.phase === "draw") { p.s.emit("drawDeck", { code: p.code }); await until(() => p.state.phase === "discard"); } p.s.emit("finishGame", { code: p.code, type }); return p; };
    const outcome = (list, p) => { const r = list.find((x) => x.user_id === id(p)); return `${r.outcome} ${r.chips_delta}`; };

    // 1. Kent on table 1 with a surrender and a player who leaves; a known duration
    const a = await h.table(4, 1);
    const t0 = Date.now(); await wait(3100); await move(a);
    const quit = cur(a); quit.s.emit("surrender", { code: quit.code }); await until(() => a[0].saw("playerSurrendered").length === 1 && a.every((p) => p.state.current !== quit.seat));
    let rest = a.filter((p) => p !== quit);
    const gone = rest.find((p) => p !== cur(rest)); gone.leave();
    rest = rest.filter((p) => p !== gone); await until(() => rest[0].saw("playerLeft").length === 1);
    const w1 = await win(rest, "kent"); const took = (Date.now() - t0) / 1000; await saved(1);
    const loser = rest.find((p) => p !== w1), g1 = rows();
    assert.deepEqual([w1, loser, quit, gone].map((p) => outcome(g1, p)), ["win 250", "loss -100", "surrender -50", "left -100"]);
    assert.ok(g1.every((r) => r.win_type === "kent" && r.table_id === 1 && r.player_count === 4 && Math.abs(r.duration_s - took) <= 1.5), "duration " + g1[0].duration_s + " / " + took);
    ok(`Kënt: win, loss, surrender, left; chips sum 0; duration ${g1[0].duration_s} s`);

    // 2. Maçung on table 1 by the same accounts' table, 3. everybody else surrenders
    const b = await h.table(2, 1); await move(b); const w2 = await win(b, "macung"); await saved(2);
    const c = await h.table(3, 1); const keep = cur(c); await move(c);
    for (let i = 1; i <= 2; i++) { const p = cur(c, keep); p.s.emit("surrender", { code: p.code }); await until(() => keep.saw("playerSurrendered").length === i && (i === 2 || cur(c, keep) !== p)); }
    await saved(3);
    const all = rows();
    assert.equal(outcome(all, w2), "win 200"); assert.equal(outcome(all, keep), "win 100");
    assert.equal(all.find((r) => r.user_id === id(keep)).win_type, "surrender");
    ok("Maçung and a win because the others surrendered");

    // Every account: money moved = history = profile
    for (const p of [...a, ...b, ...c]) {
      const u = id(p), mine = all.filter((r) => r.user_id === u), d = mine.reduce((x, r) => x + r.chips_delta, 0);
      const [bal, wins, losses, rounds, earned, lost] = sql(`select balance,wins,losses,rounds,earned,lost from public.profiles where id='${u}'`).split("|").map(Number);
      assert.equal(bal, 10000 + d); assert.equal(earned - lost, d);
      const jwt = `set request.jwt.claims = '${JSON.stringify({ sub: u, role: "authenticated", is_anonymous: false })}'`;
      const me = JSON.parse(run(own, ["-c", jwt, "-c", `set request.jwt.claim.sub = '${u}'`, "-c", "set role authenticated", "-c", "select row_to_json(x) from public.macung_my_win_stats() x"]));
      assert.deepEqual([me.wins, me.losses], [wins, losses]); assert.equal(rounds, mine.length);
      assert.equal(me.macung, mine.filter((r) => r.outcome === "win" && r.win_type === "macung").length);
      assert.equal(me.surrenders, mine.filter((r) => r.outcome === "surrender").length);
      assert.equal(Number(run(own, ["-c", jwt, "-c", `set request.jwt.claim.sub = '${u}'`, "-c", "set role authenticated", "-c", "select count(*) from public.macung_game_history"])), mine.length, "a player reads only their own rows");
    }
    ok("database = profile counters = «Statistikat e mia» for every account");

    // The panel, through the server's own module
    const panel = () => createStatistics({ key: "test", recording: true, report: (...x) => { throw new Error(x.join(" ")); },
      fetchFn: async (url, o) => ({ ok: true, status: 200, json: async () => rpc(url.split("/").pop(), JSON.parse(o.body)) }) });
    const day = await panel().period({ range: "today" }, true), top = await panel().overview(true);
    assert.equal(day.totals.rounds.value, 3); assert.equal(day.totals.players.value, 9); assert.equal(top.roundsToday.value, 3);
    assert.deepEqual(day.endings, { kent: 1, macung: 1, noClose: 1 }); assert.deepEqual(day.actions, { surrenders: 3, left: 1 });
    assert.equal(day.chips.won, 550); assert.equal(day.chips.lost, 550);
    assert.equal(day.totals.avgDuration.value, +(["1", "2", "3"].map((_, i) => Number(sql(`select max(duration_s) from public.macung_game_history group by game_id order by game_id offset ${i} limit 1`))).reduce((x, y) => x + y) / 3).toFixed(1));
    ok("panel: rounds, players, endings, surrenders, chips and duration equal the database");

    // The same round again (lost answer → retry), also at the same moment
    const n = all.length, body = h.rpc.find((x) => x.fn === "macung_record_game").body;
    assert.equal(rpc("macung_record_game", body), 0); assert.equal(rows().length, n);
    let drop = 2; h.hook = (fn) => (fn === "macung_record_game" && drop-- > 0 ? { drop: true } : null);
    const d = await h.table(2, 1); await move(d); await win(d, "kent"); await saved(6); h.hook = null; await wait(200);
    assert.equal(games(), 4); assert.equal(rows().length, n + 2);
    ok("a repeated save (answer lost twice) adds no second round");

    // Not saved: reported, never silent
    h.hook = (fn) => (fn === "macung_record_game" ? { status: 400 } : null);
    const e = await h.table(2, 1); await move(e); await win(e, "kent");
    await until(() => h.reports().some((r) => r.cat === "history.save")); h.hook = null;
    assert.equal(games(), 4);
    ok("a refused save is reported as history.save");

    // Days in Zurich: 23:59, 00:00 and the two clock changes
    sql("delete from public.macung_game_history");
    const at = ["2026-03-28T23:59:59+01", "2026-03-29T00:00:00+01", "2026-03-29T23:59:59+02", "2026-10-25T00:00:00+02", "2026-10-25T23:59:59+01", "2026-10-26T00:00:00+01"];
    at.forEach((t, i) => rpc("macung_record_game", { ...body, p_game_id: "zurich-" + i, p_played_at: t }));
    const count = (from, to) => rpc("macung_admin_stats_period", { p_from: from, p_to: to, p_prev_from: null, p_prev_to: null, p_prev_cut: false, p_recording: true, p_now: "2026-12-23T12:00:00Z" }).totals.rounds.value;
    assert.deepEqual([count("2026-03-29", "2026-03-29"), count("2026-10-25", "2026-10-25"), count("2026-10-26", "2026-10-26")], [2, 2, 1]);
    const { periodStart } = await import("file://" + path.resolve(process.env.MACUNG || "../macung", "src/gameHistory.js"));
    const now = Date.parse("2026-10-25T23:59:59+01:00") + 500;
    assert.equal(Number(sql(`select count(distinct game_id) from public.macung_game_history where played_at >= '${new Date(periodStart("today", now)).toISOString()}' and played_at <= '${new Date(now).toISOString()}'`)), 2);
    ok("days: Europe/Zurich in the panel and in the player's history, also when the clock changes");
    console.log("ALL OK");
  } finally { try { h.stop(); } catch { /* not started */ } run(PGURL, ["-c", `drop database if exists ${DB} with (force)`]); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
