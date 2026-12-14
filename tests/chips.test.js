process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
process.env.CHIPS_RETRY_MS = "5,5,5";
delete process.env.CHIPS_IDEMPOTENT;
const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyUser, applyChips, debitChips, recordOnlineRound } = require("../chips");

const ID = "0b6f4c1e-2a3b-4c5d-8e9f-001122334455";
const reply = (ok, body, status) => async () => ({ ok, status: status || (ok ? 200 : 401), json: async () => body, text: async () => JSON.stringify(body) });

// The same module with CHIPS_IDEMPOTENT=1 (after the migration is applied)
function loadIdempotent() {
  const file = require.resolve("../chips");
  const keep = require.cache[file];
  delete require.cache[file];
  process.env.CHIPS_IDEMPOTENT = "1";
  const m = require("../chips");
  delete process.env.CHIPS_IDEMPOTENT;
  require.cache[file] = keep;
  return m;
}

test("verifyUser: valid token → account id", async () => {
  let seen;
  const id = await verifyUser("tok", async (url, opts) => { seen = { url, opts }; return reply(true, { id: ID })(); });
  assert.equal(id, ID);
  assert.match(seen.url, /\/auth\/v1\/user$/);
  assert.equal(seen.opts.headers.Authorization, "Bearer tok");
});

test("verifyUser: guest / bad token → null", async () => {
  assert.equal(await verifyUser(null, reply(true, { id: ID })), null);
  assert.equal(await verifyUser("", reply(true, { id: ID })), null);
  assert.equal(await verifyUser("bad", reply(false, { msg: "invalid" })), null);
  assert.equal(await verifyUser("tok", reply(true, { id: "not-a-uuid" })), null);
  assert.equal(await verifyUser("tok", async () => { throw new Error("offline"); }), null);
});

test("applyChips: calls apply_online_chips with service key, returns {status ok, balance}", async () => {
  let seen;
  const out = await applyChips(ID, -200, async (url, opts) => { seen = { url, opts }; return reply(true, 800)(); });
  assert.deepEqual(out, { status: "ok", balance: 800 });
  assert.match(seen.url, /\/rest\/v1\/rpc\/apply_online_chips$/);
  assert.equal(seen.opts.headers.Authorization, "Bearer test-service-key");
  assert.deepEqual(JSON.parse(seen.opts.body), { p_user: ID, p_delta: -200 });
});

test("applyChips: guests / zero / bad amounts skipped; a refusal is 'failed'", async () => {
  const never = async () => { throw new Error("should not call"); };
  assert.equal((await applyChips(null, 100, never)).status, "skipped");
  assert.equal((await applyChips(ID, 0, never)).status, "skipped");
  assert.equal((await applyChips(ID, 1.5, never)).status, "skipped");
  assert.deepEqual(await applyChips(ID, 100, reply(false, { message: "denied" })), { status: "failed", balance: null });
  // success, but the answer can't be read → saved, amount unknown
  assert.equal((await applyChips(ID, 100, async () => ({ ok: true, status: 200, json: async () => { throw new Error("cut"); } }))).status, "unknown");
});

test("debitChips: calls debit_online_chips, returns what was really taken", async () => {
  let seen;
  const out = await debitChips(ID, 1000, async (url, opts) => { seen = { url, opts }; return reply(true, { debited: 300, balance: 0 })(); });
  assert.deepEqual(out, { status: "ok", debited: 300, balance: 0 });
  assert.match(seen.url, /\/rest\/v1\/rpc\/debit_online_chips$/);
  assert.deepEqual(JSON.parse(seen.opts.body), { p_user: ID, p_amount: 1000 });
});

test("debitChips: guests, bad amounts and errors take nothing (confirmed 0)", async () => {
  const never = async () => { throw new Error("should not call"); };
  for (const [u, a] of [[null, 100], [ID, 0], [ID, -5]]) assert.deepEqual(await debitChips(u, a, never), { status: "skipped", debited: 0, balance: null });
  assert.deepEqual(await debitChips(ID, 100, reply(false, { message: "denied" })), { status: "failed", debited: 0, balance: null });
  assert.equal((await debitChips(ID, 100, async () => { throw new Error("offline"); })).status, "unknown");
  // never more than asked, even if the database answers oddly
  assert.equal((await debitChips(ID, 100, reply(true, { debited: 999, balance: 5 }))).debited, 100);
  // ok without a readable amount → unknown (may be taken)
  assert.equal((await debitChips(ID, 100, reply(true, { nope: 1 }))).status, "unknown");
});

test("recordOnlineRound: calls record_online_round with service key", async () => {
  let seen;
  const st = await recordOnlineRound(ID, true, 300, async (url, opts) => { seen = { url, opts }; return reply(true, null)(); });
  assert.equal(st, "ok");
  assert.match(seen.url, /\/rest\/v1\/rpc\/record_online_round$/);
  assert.equal(seen.opts.headers.Authorization, "Bearer test-service-key");
  assert.deepEqual(JSON.parse(seen.opts.body), { p_user: ID, p_won: true, p_amount: 300 });
  // record_online_round returns nothing: a 204 answer is a success
  assert.equal(await recordOnlineRound(ID, true, 5, async () => ({ ok: true, status: 204, json: async () => { throw new Error("no body"); } })), "ok");
});

test("recordOnlineRound: guests skipped, refusal failed", async () => {
  let called = false;
  assert.equal(await recordOnlineRound(null, true, 300, async () => { called = true; return reply(true, null)(); }), "skipped");
  assert.equal(called, false);
  assert.equal(await recordOnlineRound(ID, false, 100, reply(false, { msg: "denied" })), "failed");
});

// A fake database answer sequence: numbers = HTTP status, Error = thrown
function seq(...answers) {
  let i = 0;
  const f = async (url, opts) => {
    f.calls = (f.calls || 0) + 1;
    f.bodies = [...(f.bodies || []), JSON.parse(opts.body)];
    f.url = url;
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return { ok: a === 200, status: a, json: async () => 700, text: async () => "x" };
  };
  return f;
}
const err = (code) => Object.assign(new Error("fetch failed"), { cause: { code } });

// Korrigjimi 01: without the migration nothing that may be saved is ever sent twice
test("old database functions: 500/503/502/504/408, timeouts, cut connections → 'unknown', NEVER retried", async () => {
  for (const a of [500, 503, 502, 504, 408, err("ECONNRESET"), err("UND_ERR_SOCKET"), err("UND_ERR_HEADERS_TIMEOUT"), Object.assign(new Error("t"), { name: "TimeoutError" })]) {
    const f = seq(a, 200);
    assert.deepEqual(await applyChips(ID, 100, f), { status: "unknown", balance: null }, String(a));
    assert.equal(f.calls, 1, "sent once: " + String(a));
  }
});

test("old database functions: surely not processed (429, server not reached) → retried; 4xx → failed, not retried", async () => {
  let f = seq(429, 200);
  assert.deepEqual(await applyChips(ID, 100, f), { status: "ok", balance: 700 }); assert.equal(f.calls, 2);
  f = seq(err("ECONNREFUSED"), err("ENOTFOUND"), 200);
  assert.equal((await applyChips(ID, 100, f)).status, "ok"); assert.equal(f.calls, 3);
  for (const a of [400, 401, 403, 404, 409]) {
    f = seq(a, 200);
    assert.equal((await applyChips(ID, 100, f)).status, "failed"); assert.equal(f.calls, 1);
  }
  // gives up after a few tries: still surely not saved → failed
  f = seq(429);
  assert.equal((await applyChips(ID, 100, f)).status, "failed"); assert.equal(f.calls, 4);
  // an unknown attempt makes the end result unknown, even if later ones fail clearly
  f = seq(err("ECONNREFUSED"), err("ECONNRESET"), 200);
  assert.equal((await applyChips(ID, 100, f)).status, "unknown"); assert.equal(f.calls, 2);
});

test("op id is ignored without CHIPS_IDEMPOTENT (old functions, old body)", async () => {
  const f = seq(200);
  await applyChips(ID, 100, f, "abc-1-w-0");
  assert.match(f.url, /apply_online_chips$/);
  assert.deepEqual(f.bodies[0], { p_user: ID, p_delta: 100 });
});

test("CHIPS_IDEMPOTENT=1: *_once functions with p_op; unknown answers are retried with the SAME op", async () => {
  const m = loadIdempotent();
  let f = seq(503, err("ECONNRESET"), 504, 200);
  const out = await m.applyChips(ID, 100, async (u, o) => { const r = await f(u, o); return r.ok ? { ...r, json: async () => ({ balance: 900, replayed: true }) } : r; }, "abc-1-w-0");
  assert.deepEqual(out, { status: "ok", balance: 900 });
  assert.equal(f.calls, 4);
  assert.match(f.url, /apply_online_chips_once$/);
  assert.ok(f.bodies.every((b) => b.p_op === "abc-1-w-0" && b.p_user === ID && b.p_delta === 100), "same op every time");
  // still unknown after every retry → unknown (the op can be checked in the database)
  f = seq(503);
  assert.equal((await m.debitChips(ID, 100, f, "abc-1-l-1")).status, "unknown"); assert.equal(f.calls, 4);
  // a clear refusal is not retried
  f = seq(400, 200);
  assert.equal((await m.debitChips(ID, 100, f, "abc-1-l-1")).status, "failed"); assert.equal(f.calls, 1);
  // record_online_round_once answers json
  f = seq(200);
  assert.equal(await m.recordOnlineRound(ID, true, 5, async (u, o) => { await f(u, o); return { ok: true, status: 200, json: async () => ({ recorded: true }) }; }, "abc-1-t-0"), "ok");
  assert.match(f.url, /record_online_round_once$/);
});
