const test = require("node:test");
const assert = require("node:assert");
const { makeCode, normalizeCode, JoinLimiter, clientAddress, ALPHABET } = require("../roomCode");

test("codes have 6 characters without look-alikes", () => {
  for (let i = 0; i < 2000; i++) {
    const c = makeCode();
    assert.match(c, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/);
  }
  assert.ok(!/[01OIL]/.test(ALPHABET));
});
test("a code already in use is never given again", () => {
  const taken = {};
  for (let i = 0; i < 5000; i++) { const c = makeCode(taken); assert.ok(!taken[c]); taken[c] = {}; }
});
test("typed codes are normalized", () => {
  assert.equal(normalizeCode(" abc 23x "), "ABC23X");
  assert.equal(normalizeCode(undefined), "");
  assert.equal(normalizeCode({ x: 1 }), "");
});
test("an address is blocked after 10 wrong codes and free again later", () => {
  let t = 0;
  const l = new JoinLimiter({ max: 10, windowMs: 1000, now: () => t });
  for (let i = 0; i < 9; i++) l.fail("a");
  assert.ok(!l.blocked("a"));
  l.fail("a");
  assert.ok(l.blocked("a"));
  assert.ok(!l.blocked("b"));
  t = 1001;
  assert.ok(!l.blocked("a"));
  l.sweep();
  assert.equal(l.fails.size, 0);
});
test("address comes from the first x-forwarded-for entry", () => {
  assert.equal(clientAddress({ handshake: { headers: { "x-forwarded-for": "1.2.3.4, 10.0.0.1" }, address: "10.0.0.2" } }), "1.2.3.4");
  assert.equal(clientAddress({ handshake: { headers: {}, address: "5.6.7.8" } }), "5.6.7.8");
});
