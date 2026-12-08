const test = require("node:test");
const assert = require("node:assert");
const { cleanInput, cleanName, EventLimiter } = require("../input");

test("names are trimmed and limited", () => {
  assert.equal(cleanName("  Edon   K  "), "Edon K");
  assert.equal(cleanName("x".repeat(500)).length, 24);
  assert.equal(cleanName("a\u0000b\u202ec"), "abc");
  assert.equal(cleanName({}), "Lojtar");
  assert.equal(cleanName("   "), "Lojtar");
  assert.equal(cleanName("Çështja ë"), "Çështja ë");
});
test("tableId must be a real table", () => {
  assert.equal(cleanInput({ tableId: 3 }).tableId, 3);
  assert.equal(cleanInput({ tableId: "2" }).tableId, 2);
  for (const t of [0, 6, "x", null, 2.5, { a: 1 }]) assert.equal(cleanInput({ tableId: t }).tableId, null);
});
test("other fields", () => {
  const d = cleanInput({ email: "a".repeat(300), code: ["x"], cardIdx: "3", localHand: new Array(1000).fill({}), accessToken: 5 });
  assert.equal(d.email, null);
  assert.equal(d.code, "");
  assert.equal(d.cardIdx, -1);
  assert.equal(d.localHand.length, 20);
  assert.equal(d.accessToken, null);
  assert.equal(cleanInput({ cardIdx: 4 }).cardIdx, 4);
  assert.ok(!("playerName" in cleanInput({ code: "AB" })));
});
test("limiter allows a burst, then about `rate` per second", () => {
  let t = 0;
  const l = new EventLimiter({ rate: 20, burst: 40, now: () => t });
  let ok = 0;
  for (let i = 0; i < 100; i++) if (l.take()) ok++;
  assert.equal(ok, 40);
  t = 1000;
  ok = 0;
  for (let i = 0; i < 100; i++) if (l.take()) ok++;
  assert.equal(ok, 20);
  assert.equal(l.dropped, 140);
});
