process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";
process.env.CHIPS_RETRY_MS = "5,5,5";
const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyUser, applyChips } = require("../chips");

const ID = "0b6f4c1e-2a3b-4c5d-8e9f-001122334455";
const reply = (ok, body) => async () => ({ ok, status: ok ? 200 : 401, json: async () => body, text: async () => JSON.stringify(body) });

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

test("applyChips: calls apply_online_chips with service key, returns balance", async () => {
  let seen;
  const bal = await applyChips(ID, -200, async (url, opts) => { seen = { url, opts }; return reply(true, 800)(); });
  assert.equal(bal, 800);
  assert.match(seen.url, /\/rest\/v1\/rpc\/apply_online_chips$/);
  assert.equal(seen.opts.headers.Authorization, "Bearer test-service-key");
  assert.deepEqual(JSON.parse(seen.opts.body), { p_user: ID, p_delta: -200 });
});

test("applyChips: nothing for guests, zero or bad amounts, errors → null", async () => {
  const never = async () => { throw new Error("should not call"); };
  assert.equal(await applyChips(null, 100, never), null);
  assert.equal(await applyChips(ID, 0, never), null);
  assert.equal(await applyChips(ID, 1.5, never), null);
  assert.equal(await applyChips(ID, 100, reply(false, { message: "denied" })), null);
});

const { debitChips } = require("../chips");

test("debitChips: calls debit_online_chips, returns what was really taken", async () => {
  let seen;
  const out = await debitChips(ID, 1000, async (url, opts) => { seen = { url, opts }; return reply(true, { debited: 300, balance: 0 })(); });
  assert.deepEqual(out, { debited: 300, balance: 0 });
  assert.match(seen.url, /\/rest\/v1\/rpc\/debit_online_chips$/);
  assert.deepEqual(JSON.parse(seen.opts.body), { p_user: ID, p_amount: 1000 });
});

test("debitChips: guests, bad amounts and errors take nothing", async () => {
  const never = async () => { throw new Error("should not call"); };
  const none = { debited: 0, balance: null };
  assert.deepEqual(await debitChips(null, 100, never), none);
  assert.deepEqual(await debitChips(ID, 0, never), none);
  assert.deepEqual(await debitChips(ID, -5, never), none);
  assert.deepEqual(await debitChips(ID, 100, reply(false, { message: "denied" })), none);
  assert.deepEqual(await debitChips(ID, 100, async () => { throw new Error("offline"); }), none);
  // never more than asked, even if the database answers oddly
  assert.equal((await debitChips(ID, 100, reply(true, { debited: 999, balance: 5 }))).debited, 100);
});

test("recordOnlineRound: calls record_online_round with service key", async () => {
  const { recordOnlineRound } = require("../chips");
  let seen;
  const ok = await recordOnlineRound(ID, true, 300, async (url, opts) => { seen = { url, opts }; return reply(true, null)(); });
  assert.equal(ok, true);
  assert.match(seen.url, /\/rest\/v1\/rpc\/record_online_round$/);
  assert.equal(seen.opts.headers.Authorization, "Bearer test-service-key");
  assert.deepEqual(JSON.parse(seen.opts.body), { p_user: ID, p_won: true, p_amount: 300 });
});

test("recordOnlineRound: guests and errors save nothing", async () => {
  const { recordOnlineRound } = require("../chips");
  let called = false;
  assert.equal(await recordOnlineRound(null, true, 300, async () => { called = true; return reply(true, null)(); }), false);
  assert.equal(called, false);
  assert.equal(await recordOnlineRound(ID, false, 100, reply(false, { msg: "denied" })), false);
  assert.equal(await recordOnlineRound(ID, false, 100, async () => { throw new Error("offline"); }), false);
});

// Pika 06: a database call is tried again only when it surely changed nothing
test("retries: 429/500/503 and an unreachable server are tried again; 504, timeouts and cut connections never", async () => {
  const seq = (...answers) => {
    let i = 0;
    const f = async () => {
      f.calls = (f.calls || 0) + 1;
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a instanceof Error) throw a;
      return { ok: a === 200, status: a, json: async () => 700, text: async () => "x" };
    };
    return f;
  };
  const err = (code) => Object.assign(new Error("fetch failed"), { cause: { code } });
  let f = seq(503, 200);
  assert.equal(await applyChips(ID, 100, f), 700); assert.equal(f.calls, 2);
  f = seq(500, 429, 200);
  assert.equal(await applyChips(ID, 100, f), 700); assert.equal(f.calls, 3);
  f = seq(err("ECONNREFUSED"), 200);
  assert.equal(await applyChips(ID, 100, f), 700); assert.equal(f.calls, 2);
  // may already be saved → never twice
  for (const a of [504, 502, 401, err("ECONNRESET"), err("UND_ERR_HEADERS_TIMEOUT"), new Error("aborted")]) {
    f = seq(a, 200);
    assert.equal(await applyChips(ID, 100, f), null); assert.equal(f.calls, 1);
  }
  // gives up after a few tries
  f = seq(503);
  assert.equal(await applyChips(ID, 100, f), null); assert.equal(f.calls, 4);
  const { debitChips, recordOnlineRound } = require("../chips");
  f = seq(503, 200);
  f.json = undefined;
  const g = async (...a) => { const r = await f(...a); return r.ok ? { ...r, json: async () => ({ debited: 100, balance: 0 }) } : r; };
  assert.deepEqual(await debitChips(ID, 100, g), { debited: 100, balance: 0 });
  // record_online_round returns nothing: a 204 answer is a success
  assert.equal(await recordOnlineRound(ID, true, 5, async () => ({ ok: true, status: 204, json: async () => { throw new Error("no body"); } })), true);
});
