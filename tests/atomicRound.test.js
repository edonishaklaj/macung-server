// CHIPS_ATOMIC=1: a whole round is saved in one database transaction
// (settle_online_round, macung repo: 20261230120000). The real server is killed
// in every phase. In CI the database is the harness's fake one; the same tests
// run on a real local PostgreSQL 17 with all migrations:
//   ATOMIC_PG=postgres://postgres@localhost:5432/postgres MACUNG_SUPABASE=../macung/supabase \
//     node --test tests/atomicRound.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, cur, move } = require("./helpers/harness");
const { upToWin } = require("./helpers/roundEnd");

const ANY = ["--require", path.join(__dirname, "helpers", "anyHandWins.js")];
const PG = process.env.ATOMIC_PG;
const ON = { CHIPS_IDEMPOTENT: "1", CHIPS_ATOMIC: "1", GAME_HISTORY: "1", CHIPS_RETRY_MS: "50,100,200" };
const ROUND = "settle_online_round";
const STEPS = ["debit_online_chips", "apply_online_chips", "record_online_round", "macung_record_game"];
const MIGRATION = "20261230120000_settle_online_round.sql";

async function withServer(env, fn, { skip } = {}) {
  const h = harness({ ...ON, ...env }, { nodeArgs: ANY });
  const db = PG ? require("./helpers/postgres").database(PG, path.resolve(process.env.MACUNG_SUPABASE), { skip }) : null;
  if (db) h.database = db.call;
  h.db = db;
  await h.start();
  try { await fn(h); } finally { h.stop(); db?.drop(); }
}
const once = (fn) => fn.replace(/_once$/, "");
const id = (h, p) => h.ids["t-" + p.name];
const setBalance = (h, p, n) => (h.db ? h.db.sql(`update public.profiles set balance=${n} where id='${id(h, p)}'`) : (h.balances[id(h, p)] = n));
const balance = (h, p) => (h.db ? Number(h.db.sql(`select balance from public.profiles where id='${id(h, p)}'`)) : h.balanceOf(p));
// what the database holds, whichever it is
function saved(h) {
  if (h.db) {
    const [debits, credits, stats, history] = h.db.sql(`select count(*) filter (where kind='debit' and op_id !~ '-s-'), count(*) filter (where kind='credit'), count(*) filter (where kind='stats'),
      (select count(distinct game_id) from public.macung_game_history) from public.online_chip_ops`).split("|").map(Number);
    return { debits, credits, stats, history };
  }
  const n = (fn, ok = () => true) => h.rpc.filter((x) => x.fn === fn && !x.failed && !x.replayed && ok(x)).length;
  return { debits: n(STEPS[0], (x) => !/-s-/.test(x.body.p_op)), credits: n(STEPS[1]), stats: n(STEPS[2]), history: n(STEPS[3]) };
}
const four = (h, g) => [g.winner, g.dealer, g.quitter, g.leaver].map((p) => balance(h, p));
const WHOLE = { debits: 2, credits: 1, stats: 4, history: 1 }, NOTHING = { debits: 0, credits: 0, stats: 0, history: 0 };
function whole(h, g) {
  assert.deepEqual(four(h, g), [10250, 9900, 9950, 9900]);
  assert.deepEqual(saved(h), WHOLE);
}
function onlyTheFee(h, g) {
  assert.deepEqual(four(h, g), [10000, 10000, 9950, 10000], "nobody paid a round that isn't saved; only the earlier surrender fee");
  assert.deepEqual(saved(h), NOTHING);
}
const reconcile = (h) => {
  if (!h.db) return null;
  h.db.sql("update public.online_chip_ops set created_at = now() - interval '1 hour'");
  return h.db.file("checks/chips_reconcile.sql").split("\n").filter(Boolean).map((l) => l.split("|")[0]);
};
const cats = (h, cat) => h.reports().filter((r) => r.cat === cat);
// at the first call of the whole round: kill the server, and answer like `how`
function killAtRound(h, signal, how) {
  let hit = false;
  h.hook = (fn) => { if (fn !== ROUND || hit) return null; hit = true; h.server.kill(signal); return how; };
}

test("CHIPS_ATOMIC=1" + (PG ? " (PostgreSQL)" : ""), { concurrency: PG ? 3 : 4 }, async (t) => {
  const jobs = [];
  const add = (name, fn) => jobs.push(t.test(name, fn));

  add("a round: one call, the same amounts, stats and history; players get balances and confirmed amounts", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    h.hook = (fn) => { assert.ok(fn === ROUND || !STEPS.includes(once(fn)), "no separate step: " + fn); return null; };
    g.win();
    await until(() => g.winner.saw("paymentsSettled").length === 1);
    whole(h, g);
    assert.deepEqual(g.dealer.saw("paymentsSettled")[0].data.payments, { [g.winner.seat]: 250, [g.dealer.seat]: -100, [g.quitter.seat]: -50, [g.leaver.seat]: -100 });
    assert.equal(g.winner.saw("balanceUpdate").at(-1).data.balance, 10250);
    assert.equal(g.dealer.saw("balanceUpdate").at(-1).data.balance, 9900);
    assert.equal(h.rpc.filter((x) => x.fn === ROUND).length, 1);
    if (h.db) {
      assert.deepEqual(reconcile(h), []);
      const rows = JSON.parse(h.db.sql("select json_agg(json_build_object('o',outcome,'d',chips_delta,'p',details->'participants') order by chips_delta desc) from public.macung_game_history"));
      assert.deepEqual(rows.map((x) => x.o + x.d).sort(), ["left-100", "loss-100", "surrender-50", "win250"]);
      assert.equal(rows[0].p.reduce((a, x) => a + x.delta, 0), 0);
    }
  }));

  // ── killed at once (SIGKILL) ─────────────────────────────────────────────
  add("SIGKILL before the request reaches the database: nobody paid", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    killAtRound(h, "SIGKILL", { lose: true });
    g.win();
    assert.equal((await h.exited).signal, "SIGKILL");
    onlyTheFee(h, g);
    if (h.db) assert.deepEqual(reconcile(h), ["DOREZIM"], "the surrender fee is found by the check");
    h.hook = null; await h.boot(); await wait(200);
    onlyTheFee(h, g);
  }));
  for (const [when, how] of [["while the database works", { delay: 200 }], ["after the database saved it, before the answer", { drop: true }]]) {
    add(`SIGKILL ${when}: the whole round is saved, stats and history too`, () => withServer({}, async (h) => {
      const g = await upToWin(h);
      killAtRound(h, "SIGKILL", how);
      g.win();
      assert.equal((await h.exited).signal, "SIGKILL");
      await until(() => saved(h).history === 1);
      whole(h, g);
      h.hook = null; await h.boot(); await wait(200);
      whole(h, g);
      if (h.db) assert.deepEqual(reconcile(h), []);
    }));
  }
  add("SIGKILL while the surrender fee is being saved: only that fee; the round never started paying", () => withServer({}, async (h) => {
    const ps = await h.table(3, 1);
    await move(ps);
    const p = cur(ps);
    h.hook = (fn) => { if (once(fn) !== "debit_online_chips") return null; h.server.kill("SIGKILL"); return { delay: 100 }; };
    p.s.emit("surrender", { code: p.code });
    await h.exited;
    await until(() => balance(h, p) === 9950);
    assert.deepEqual(saved(h), NOTHING);
  }));

  // ── stopped normally ─────────────────────────────────────────────────────
  add("SIGTERM during the payment, slow database: saved whole, exit 0", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    killAtRound(h, "SIGTERM", { delay: 500 });
    g.win();
    assert.equal((await h.exited).code, 0);
    whole(h, g);
    assert.equal(g.winner.saw("paymentsSettled").length, 1);
  }));
  add("SIGTERM in a running round: the surrender fee goes back, the check finds nothing", () => withServer({}, async (h) => {
    const ps = await h.table(3, 1);
    await move(ps);
    const p = cur(ps);
    p.s.emit("surrender", { code: p.code });
    await until(() => p.saw("balanceUpdate").length === 1);
    h.server.kill("SIGTERM");
    assert.equal((await h.exited).code, 0);
    ps.forEach((x) => assert.equal(balance(h, x), 10000));
    if (h.db) assert.deepEqual(reconcile(h), []);
  }));

  // ── the database's answer ────────────────────────────────────────────────
  add("the answer is lost twice: asked again, saved once, confirmed amounts shown, no alarm", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    let n = 0;
    h.hook = (fn) => (fn === ROUND && n++ < 2 ? (n === 1 ? { drop: true } : { after: 502 }) : null);
    g.win();
    await until(() => g.winner.saw("paymentsSettled").length === 1);
    assert.equal(n, 3);
    whole(h, g);
    assert.ok(!h.reports().some((r) => r.level === "CRITICAL"));
  }));
  add("the surrender fee's answer is lost for good: the round reads what was really taken (not once more)", () => withServer({ CHIPS_RETRY_MS: "10" }, async (h) => {
    h.hook = (fn) => (once(fn) === "debit_online_chips" ? { drop: true } : null);
    const g = await upToWin(h);
    await until(() => cats(h, "db.rpc").length === 1);
    g.win();
    await until(() => g.winner.saw("paymentsSettled").length === 1);
    whole(h, g);
  }));
  add("the surrender fee never reached the database: taken with the round, once", () => withServer({ CHIPS_RETRY_MS: "10" }, async (h) => {
    h.hook = (fn) => (once(fn) === "debit_online_chips" ? { lose: true } : null);
    const g = await upToWin(h);
    await until(() => cats(h, "db.rpc").length === 1);
    assert.equal(balance(h, g.quitter), 10000);
    g.win();
    await until(() => g.winner.saw("paymentsSettled").length === 1);
    whole(h, g);
  }));
  add("the database never answers: UNKNOWN, nothing shown as paid, no step is sent separately", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    h.hook = (fn) => (fn === ROUND ? { status: 503 } : null);
    g.win();
    await until(() => cats(h, "chips.unknown").length === 1);
    onlyTheFee(h, g);
    assert.match(cats(h, "chips.unknown")[0].op, /^[0-9a-f]{12}-1$/);
    assert.equal(g.winner.saw("paymentsSettled").length, 0);
  }));
  add("the database refuses the round (400): UNPAID, nobody pays, no fallback to the steps", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    h.hook = (fn) => (fn === ROUND ? { status: 400 } : null);
    g.win();
    await until(() => cats(h, "chips.unpaid").length === 1);
    await wait(150);
    onlyTheFee(h, g);
  }));

  // ── the accounts ─────────────────────────────────────────────────────────
  add("not enough chips: at most the balance is taken and the winner gets exactly that", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    setBalance(h, g.dealer, 30); setBalance(h, g.leaver, 0);
    g.win();
    await until(() => g.winner.saw("paymentsSettled").length === 1);
    assert.deepEqual(four(h, g), [10080, 0, 9950, 0]);
    assert.equal(g.winner.saw("paymentsSettled")[0].data.payments[g.winner.seat], 80);
  }));
  add("everybody else surrenders: the last player gets the fees in one call", () => withServer({}, async (h) => {
    const ps = await h.table(3, 1);
    const w = cur(ps);
    await move(ps);
    for (let i = 1; i <= 2; i++) {
      const p = cur(ps, w);
      p.s.emit("surrender", { code: p.code });
      await until(() => w.saw("playerSurrendered").length === i && (i === 2 || cur(ps, w) !== p));
    }
    await until(() => w.saw("paymentsSettled").length === 1);
    assert.equal(balance(h, w), 10100);
    assert.deepEqual(saved(h), { debits: 0, credits: 1, stats: 3, history: 1 });
  }));

  // ── the switch ───────────────────────────────────────────────────────────
  for (const [name, env] of [["off (as today)", { CHIPS_ATOMIC: "" }], ["CHIPS_ATOMIC=1 without CHIPS_IDEMPOTENT=1: ignored and reported", { CHIPS_IDEMPOTENT: "" }]]) {
    add(`${name}: paid step by step`, () => withServer(env, async (h) => {
      const g = await upToWin(h);
      h.hook = (fn) => { assert.notEqual(fn, ROUND); return null; };
      g.win();
      await until(() => g.winner.saw("paymentsSettled").length === 1);
      await until(() => h.rpc.filter((x) => once(x.fn) === "record_online_round").length === 4 && h.rpc.some((x) => x.fn === "macung_record_game"));
      assert.deepEqual(four(h, g), [10250, 9900, 9950, 9900]);
      assert.equal(cats(h, "chips.config").length, env.CHIPS_IDEMPOTENT === "" ? 1 : 0);
    }));
  }
  add("the variable is on before the migration: reported, and the round is paid step by step", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    if (!h.db) h.hook = (fn) => (fn === ROUND ? { status: 404 } : null);
    g.win();
    await until(() => saved(h).history === 1 && saved(h).stats === 4);
    whole(h, g);
    assert.equal(cats(h, "chips.config")[0].level, "CRITICAL");
  }, { skip: [MIGRATION] }));
  await Promise.all(jobs);
});
