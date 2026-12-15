// Pika 14: players online now. Unit tests for presence.js, then the real
// server with real socket.io clients: several players, several tabs, guests,
// lost internet and reconnect, and that only a number is ever sent.
const test = require("node:test");
const assert = require("node:assert/strict");
const { io: ioc } = require("socket.io-client");
const { Presence } = require("../presence");
const { harness } = require("./helpers/harness");

const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const G3 = "33333333-3333-4333-8333-333333333333";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout: " + fn); await wait(10); }
}

test("unit: one player with many tabs/devices counts once", () => {
  const p = new Presence({ throttleMs: 5 });
  p.add("a", { userId: "u1", guestId: G1 });
  p.add("b", { userId: "u1", guestId: G1 }); // 2nd tab
  p.add("c", { userId: "u1", guestId: G2 }); // phone
  assert.equal(p.count(), 1);
  p.add("d", { guestId: G1 });               // old tab of the same browser, not signed in
  assert.equal(p.count(), 1);
  p.add("e", { guestId: G3 });               // another guest, 2 tabs
  p.add("f", { guestId: G3 });
  p.add("g", { userId: "u2" });
  assert.equal(p.count(), 3);
  p.remove("a"); p.remove("b"); p.remove("c");
  assert.equal(p.count(), 3, "the guest tab of u1's browser now counts as a guest");
  p.remove("d"); p.remove("e"); p.remove("f"); p.remove("g");
  assert.equal(p.count(), 0);
});

test("unit: an invalid guest id counts per connection; too many connections from one address are refused", () => {
  const p = new Presence({ throttleMs: 5, maxPerAddress: 3 });
  assert.ok(p.add("a", { guestId: "<b>x</b>", address: "1.1.1.1" }));
  assert.ok(p.add("b", { address: "1.1.1.1" }));
  assert.equal(p.count(), 2);
  assert.ok(p.add("c", { guestId: G1, address: "1.1.1.1" }));
  assert.equal(p.add("d", { guestId: G2, address: "1.1.1.1" }), false);
  assert.equal(p.count(), 3);
  p.remove("a");
  assert.ok(p.add("d", { guestId: G2, address: "1.1.1.1" }));
  p.remove("nobody"); // unknown id: no change, no error
  assert.equal(p.count(), 3);
});

test("unit: changes are grouped and only a new number is sent", async () => {
  const sent = [];
  const p = new Presence({ throttleMs: 30, onChange: (s) => sent.push(s) });
  for (let i = 0; i < 20; i++) p.add("s" + i, { userId: "u" + i });
  await wait(60);
  assert.deepEqual(sent, [{ players: 20 }]);
  p.add("x", { userId: "u0" }); // same player, new tab: number unchanged
  await wait(60);
  assert.equal(sent.length, 1);
  p.remove("x"); p.add("y", { userId: "u99" }); p.remove("y");
  await wait(60);
  assert.equal(sent.length, 1, "back to the same number: nothing sent");
});

test("server: several players, tabs, guests, lost internet and reconnect", async (t) => {
  const h = harness({ PRESENCE_THROTTLE_MS: "50" });
  await h.start();
  t.after(() => h.stop());
  const tab = (auth) => {
    const s = ioc(h.URL + "/presence", { auth, transports: ["websocket"], forceNew: true, reconnectionDelay: 50, reconnectionDelayMax: 100 });
    s.seen = [];
    s.on("online", (d) => { s.last = d; s.seen.push(d); });
    h.sockets.push(s);
    return s;
  };
  const a1 = tab({ token: "t-A", guest: G1 });
  const a2 = tab({ token: "t-A", guest: G1 });     // same player, 2nd tab
  const b = tab({ token: "t-B", guest: G2 });
  const g1 = tab({ guest: G3 });                  // guest, 2 tabs
  const g2 = tab({ guest: G3 });
  await until(() => [a1, a2, b, g1, g2].every((s) => s.last && s.last.players === 3));

  // only a number: no names, ids or addresses
  for (const s of [a1, b, g1]) for (const d of s.seen) assert.deepEqual(Object.keys(d), ["players"]);

  // a tab closed: same player still online
  a2.disconnect();
  await wait(200);
  assert.equal(b.last.players, 3);

  // B loses the internet → the server notices, B is no longer counted
  b.io.reconnection(false); b.io.engine.close();
  await until(() => a1.last.players === 2);
  // B's internet is back → counted again, and B gets the number at once
  b.io.reconnection(true); b.connect();
  await until(() => b.connected && b.last.players === 3 && a1.last.players === 3);

  // the guest closes both tabs
  g1.disconnect(); g2.disconnect();
  await until(() => a1.last.players === 2);

  // the game's own connection (and its rooms) does not change the count
  const p = h.player("C"); p.connect();
  await p.emit("createRoom", { playerName: "C", tableId: "t1", accessToken: "t-C" });
  await wait(200);
  assert.equal(a1.last.players, 2);
});

test("server: a closed server gives no number to show", async () => {
  const s = ioc("http://127.0.0.1:1/presence", { transports: ["websocket"], forceNew: true, reconnection: false });
  let got = null;
  s.on("online", (d) => (got = d));
  await new Promise((r) => s.on("connect_error", r));
  assert.equal(got, null);
  s.close();
});
