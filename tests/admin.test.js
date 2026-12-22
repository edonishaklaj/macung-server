// Pika 97: /api/admin/* on the real server (child process) with a fake Supabase.
// Test sessions only: "t-…" = account, "anon-…" = anonymous, anything else = refused (401).
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { harness, move } = require("./helpers/harness");
const { createAdminRouter, adminUserId, bearerToken, RateLimiter } = require("../admin");

const ADMIN = "00000000-0000-4000-8000-000000000001"; // the harness gives this id to its first account
const h = harness({ ADMIN_USER_ID: `  ${ADMIN.toUpperCase()} `, ADMIN_RATE_MAX: "8" });
let ip = 0;
test.before(async () => {
  await h.start();
  assert.equal((await me("t-admin")).status, 200); // first token → id …0001
});
test.after(() => h.stop());
test.afterEach(() => { h.authDown = null; h.sockets.forEach((s) => s.close()); });

// Every call from its own address, unless one is given
async function call(path, { token, headers = {}, address, base = h.URL, ...init } = {}) {
  const res = await fetch(base + path, { ...init, headers: {
    "x-forwarded-for": address || `10.0.0.${++ip}`, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, headers: res.headers };
}
const me = (token, o) => call("/api/admin/me", { token, ...o });

test("administrator: 200, not cached", async () => {
  const r = await me("t-admin");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { admin: true });
  assert.equal(r.headers.get("cache-control"), "no-store");
});

test("normal player: 403, whatever they claim about themselves", async () => {
  for (const o of [{}, { headers: { "x-admin": "true", "x-user-id": ADMIN, cookie: `admin=1; userId=${ADMIN}` } }]) {
    const r = await me("t-player", o);
    assert.equal(r.status, 403);
    assert.deepEqual(r.body, { error: "FORBIDDEN" });
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  assert.equal((await call(`/api/admin/me?userId=${ADMIN}&admin=true`, { token: "t-player" })).status, 403);
});

test("guest, anonymous, invalid and expired sessions: 401", async () => {
  for (const token of [undefined, "anon-x", "expired-token", "wrong", ADMIN]) {
    const r = await me(token);
    assert.equal(r.status, 401, String(token));
    assert.deepEqual(r.body, { error: "AUTH_REQUIRED" });
    assert.equal(r.headers.get("cache-control"), "no-store");
  }
  const calls = h.authCalls.length;
  for (const Authorization of ["t-admin", "Basic t-admin", "Bearer", "Bearer t-admin extra", "Bearer " + "x".repeat(9000)])
    assert.equal((await me(null, { headers: { Authorization } })).status, 401, Authorization.slice(0, 30));
  assert.equal((await call("/api/admin/me?access_token=t-admin")).status, 401, "token only in the header");
  assert.equal(h.authCalls.length, calls, "malformed headers never reach Supabase");
});

test("the account is checked again for every request (session ended → 401 at once)", async () => {
  const before = h.authCalls.length;
  assert.equal((await me("t-admin")).status, 200);
  h.authDown = 401;
  assert.equal((await me("t-admin")).status, 401);
  assert.equal(h.authCalls.length, before + 2);
});

test("Supabase unavailable: 503, never access", async () => {
  for (const down of [500, 503, "drop"]) {
    h.authDown = down;
    const r = await me("t-admin");
    assert.equal(r.status, 503, String(down));
    assert.deepEqual(r.body, { error: "UNAVAILABLE" });
  }
});

test("every /api/admin path and method is protected, also ones that do not exist", async () => {
  for (const path of ["/api/admin", "/api/admin/", "/api/admin/users", "/API/Admin/me", "/api/admin/me/"])
    for (const method of ["GET", "POST", "DELETE"]) {
      assert.equal((await call(path, { method })).status, 401, `${method} ${path}`);
      assert.equal((await call(path, { method, token: "t-player" })).status, 403, `${method} ${path}`);
    }
  const r = await call("/api/admin/nothing", { token: "t-admin" });
  assert.equal(r.status, 404);
  assert.deepEqual(r.body, { error: "NOT_FOUND" });
});

test("a request body is not read before the account was checked; errors show no details", async () => {
  const o = { method: "POST", body: "{broken", headers: { "Content-Type": "application/json" } };
  assert.equal((await call("/api/admin/me", o)).status, 401);
  const r = await call("/api/admin/me", { ...o, token: "t-admin" });
  assert.equal(r.status, 400);
  assert.deepEqual(r.body, { error: "BAD_REQUEST" });
});

test("rate limit: 429 with the time to wait; other addresses go on", async () => {
  const address = "192.0.2.9";
  for (let i = 0; i < 8; i++) assert.equal((await me("t-player", { address })).status, 403);
  const calls = h.authCalls.length;
  const r = await me("t-admin", { address });
  assert.equal(r.status, 429);
  assert.equal(r.body.error, "RATE_LIMITED");
  assert.ok(r.body.retryAfter > 0);
  assert.equal(r.headers.get("retry-after"), String(r.body.retryAfter));
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(h.authCalls.length, calls, "Supabase is not asked");
  assert.equal((await me("t-admin")).status, 200);
});

test("CORS as before: the game's sites only, with the Authorization header", async () => {
  const pre = (Origin) => call("/api/admin/me", { method: "OPTIONS", headers: { Origin, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
  const ok = await pre("https://macung.com");
  assert.equal(ok.status, 204);
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://macung.com");
  assert.match(ok.headers.get("access-control-allow-headers"), /authorization/i);
  assert.equal((await pre("https://evil.com")).headers.get("access-control-allow-origin"), null);
});

test("log: refusals are written, without token, id or address", async () => {
  await me("t-player", { address: "203.0.113.77" });
  const got = h.reports().filter((r) => r.cat === "admin.access");
  for (const status of [401, 403, 429]) assert.ok(got.some((r) => r.status === status), String(status));
  assert.match(got.find((r) => r.status === 403).user, /^u[0-9a-f]{12}$/);
  assert.ok(h.logs.some((l) => l.startsWith("[ADMIN] access granted")));
  const all = h.logs.join("\n");
  for (const secret of ["t-player", "t-admin", "expired-token", ADMIN, "203.0.113.77"]) assert.ok(!all.includes(secret), secret);
});

test("the online game works as before next to the admin API", async () => {
  const ps = await h.table(2);
  await move(ps);
});

test("ADMIN_USER_ID missing or not valid: nobody gets in, the game goes on", async () => {
  for (const id of ["", "not-a-uuid"]) {
    const s = harness({ ADMIN_USER_ID: id });
    await s.start();
    try {
      const get = (token) => call("/api/admin/me", { token, base: s.URL });
      const r = await get("t-first");
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { error: "UNAVAILABLE" });
      assert.equal((await get()).status, 401);
      assert.ok(s.reports().some((x) => x.cat === "admin.config"));
      assert.ok(!s.logs.some((l) => l.includes("not-a-uuid")));
      await move(await s.table(2));
    } finally { s.stop(); }
  }
});

test("adminUserId: exactly one UUID, otherwise nobody", () => {
  assert.equal(adminUserId({ ADMIN_USER_ID: ` ${ADMIN.toUpperCase()}\n` }), ADMIN);
  for (const v of [undefined, "", " ", "admin", "a@b.ch", ADMIN + "," + ADMIN, `"${ADMIN}"`, ADMIN.slice(1), "00000000-0000-0000-0000-000000000000", "*"])
    assert.equal(adminUserId({ ADMIN_USER_ID: v }), null, String(v));
});

test("bearerToken", () => {
  assert.equal(bearerToken("bearer abc.def"), "abc.def");
  for (const v of [undefined, "", "abc", "Bearer", "Bearer a b", "Bearer a,b", ["Bearer a"]]) assert.equal(bearerToken(v), null);
});

test("RateLimiter: opens again after the window; memory stays bounded", () => {
  let t = 0;
  const l = new RateLimiter({ max: 2, windowMs: 1000, now: () => t, maxKeys: 3 });
  assert.deepEqual([l.hit("a"), l.hit("a"), l.hit("a")], [0, 0, 1]);
  t = 1000;
  assert.equal(l.hit("a"), 0);
  for (let i = 0; i < 50; i++) l.hit("k" + i);
  assert.ok(l.hits.size <= 3);
});

// The router alone: cases the real server cannot show
async function alone(deps, fn) {
  const app = express();
  app.use("/api/admin", createAdminRouter({ env: { ADMIN_USER_ID: ADMIN }, log() {}, userRef: () => "u1", report() {}, ...deps }));
  const s = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
  try { await fn(`http://127.0.0.1:${s.address().port}`); } finally { s.closeAllConnections(); s.close(); }
}

test("unexpected answers of the account check never open the door", async () => {
  for (const answer of [null, undefined, {}, { status: "ok" }, { status: "ok", userId: null }, { status: "ok", userId: [ADMIN] }, { userId: ADMIN }, { status: "OK", userId: ADMIN }])
    await alone({ verifyAccount: async () => answer }, async (base) => assert.equal((await me("x", { base })).status, 503, JSON.stringify(answer)));
  await alone({ verifyAccount: async () => { throw new Error("boom"); } }, async (base) => assert.equal((await me("x", { base })).status, 503));
});

test("shared limit: forged addresses cannot flood Supabase", async () => {
  let n = 0;
  await alone({ env: { ADMIN_USER_ID: ADMIN, ADMIN_RATE_MAX_TOTAL: "5" }, verifyAccount: async () => { n++; return { status: "invalid" }; } }, async (base) => {
    const got = [];
    for (let i = 0; i < 8; i++) got.push((await me("x", { base })).status);
    assert.deepEqual(got, [401, 401, 401, 401, 401, 429, 429, 429]);
    assert.equal(n, 5);
  });
});
