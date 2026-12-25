// The invitation counts as delivered only when a page confirms that it is on the
// screen. Real server, real sockets, fake Supabase and OneSignal: no real push.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const {io} = require("socket.io-client");
const {harness, wait} = require("./helpers/harness");
const {attachInvites} = require("../friendInvite");

const ACK_MS = 700;

async function setup(t, {push = [200, {id: "n1"}]} = {}) {
  const pushes = [];
  const one = http.createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => { pushes.push(JSON.parse(body)); res.writeHead(push[0], {"Content-Type": "application/json"}); res.end(JSON.stringify(push[1])); });
  });
  await new Promise(r => one.listen(0, "127.0.0.1", r));
  const h = harness({INVITE_ACK_MS: String(ACK_MS), ONESIGNAL_APP_ID: "test-app", ONESIGNAL_REST_API_KEY: "test-key",
    ONESIGNAL_FAKE_URL: `http://127.0.0.1:${one.address().port}`},
    {nodeArgs: ["--require", path.join(__dirname, "helpers", "fakeOneSignal.js")]});
  await h.start();
  t.after(() => { h.stop(); one.close(); });
  h.answers = {macung_block_peers: () => [], macung_push_invite: () => true};
  // mode: "shown" confirms · "old" shows it but knows no confirmation · "hidden" stays silent
  async function tab(token, mode) {
    const s = io(h.URL + "/presence", {auth: {token}, transports: ["websocket"], forceNew: true});
    h.sockets.push(s);
    s.invites = [];
    s.on("gameInvite", (data, shown) => { s.invites.push(data); s.shown = shown; if (mode === "shown") shown(true); });
    await new Promise((ok, no) => { const timer = setTimeout(() => no(new Error("presence unavailable")), 4000); s.once("online", () => { clearTimeout(timer); ok(); }); });
    return s;
  }
  const a = await tab("t-A");
  const host = h.player("A");
  const {code} = await host.emit("createRoom", {playerName: "A", accessToken: "t-A", tableId: 3});
  const invite = async token => {
    const id = h.ids[token], from = Date.now();
    h.friendPage = auth => auth === "Bearer t-A" ? [{id}] : [];
    const ok = await a.timeout(6000).emitWithAck("inviteFriend", {code, id, offset: 0});
    return {ok, ms: Date.now() - from};
  };
  return {h, tab, invite, pushes, code};
}

test("a phone that sleeps: connection alive, no confirmation → push; waking up sends nothing more", async t => {
  const {h, tab, invite, pushes, code} = await setup(t);
  const b = await tab("t-B", "shown");
  const tcp = b.io.engine.transport.ws._socket;
  tcp.pause(); // locked: the connection stays open, nothing is read
  const {ok, ms} = await invite("t-B");
  assert.equal(ok, true);
  assert.ok(ms >= ACK_MS - 50, "waited for the page first");
  assert.deepEqual(pushes.map(p => p.include_aliases.external_id), [[h.ids["t-B"]]]);
  assert.equal(pushes[0].url, `https://www.macung.com/?njoftim=ftese&dhoma=${code}`);
  tcp.resume(); // awake: the late confirmation is ignored
  await wait(ACK_MS + 300);
  assert.equal(b.invites.length, 1);
  assert.equal(pushes.length, 1);
});

test("two devices: one confirms → no push; both silent → one push", async t => {
  const {h, tab, invite, pushes} = await setup(t);
  const b1 = await tab("t-B", "hidden"), b2 = await tab("t-B", "shown");
  const first = await invite("t-B");
  assert.equal(first.ok, true);
  assert.ok(first.ms < ACK_MS, "answered at the first confirmation");
  await wait(ACK_MS + 300);
  assert.equal(pushes.length, 0);
  assert.deepEqual([b1.invites.length, b2.invites.length], [1, 1]);
  await tab("t-C", "hidden"); await tab("t-C", "hidden");
  await wait(1000); // the server's 1.5 s invite pace
  assert.equal((await invite("t-C")).ok, true);
  assert.deepEqual(pushes.map(p => p.include_aliases.external_id), [[h.ids["t-C"]]]);
});

test("late confirmation: one push, one invitation on the page", async t => {
  const {tab, invite, pushes} = await setup(t);
  const b = await tab("t-B", "hidden");
  assert.equal((await invite("t-B")).ok, true);
  b.shown(true);
  await wait(300);
  assert.equal(pushes.length, 1);
  assert.equal(b.invites.length, 1);
  await wait(1200);
  assert.equal((await invite("t-B")).ok, false, "same friend again within a minute");
  assert.equal(pushes.length, 1);
});

test("old page: shows the invitation without confirming → push too", async t => {
  const {tab, invite, pushes} = await setup(t);
  const b = await tab("t-B", "old");
  assert.equal((await invite("t-B")).ok, true);
  assert.equal(b.invites.length, 1);
  assert.equal(pushes.length, 1);
});

test("nobody confirms and no device is subscribed → the host sees no success, may try again", async t => {
  const {h, tab, invite, pushes} = await setup(t, {push: [200, {id: "", errors: ["not subscribed"]}]});
  await tab("t-B", "hidden");
  assert.equal((await invite("t-B")).ok, false);
  await wait(1000);
  assert.equal((await invite("t-B")).ok, false);
  assert.equal(pushes.length, 2);
  const line = h.logs.join("").split("\n").find(l => l.includes("no_recipients"));
  assert.ok(line, "in the server log");
  assert.ok(!line.includes(h.ids["t-B"]) && !/"user"/.test(line), "no account in it");
});

// What happens during the wait (the function itself, no server)
const A = "a", B = "b", code = "ABCDEF";
function direct({onEmit = () => {}, started = false} = {}) {
  const mine = {players: [{seat: 0, userId: A, name: "A"}], pending: [], host: 0, tableId: 1};
  const other = {players: [{seat: 0, userId: B}], pending: [], surrendered: new Set(), started};
  const pushes = [], emitted = [];
  const page = {connected: true, timeout: () => page, emit(e, data, ack) { emitted.push(data); onEmit({mine, other}); setTimeout(() => ack(new Error("timeout")), 5); }};
  const done = new Promise(res => attachInvites({connected: true, on: (e, fn) => fn({code, id: B, offset: 0}, res)}, A,
    {[code]: mine, GAME22: other}, {sockets: new Map([["s", {userId: B}]])}, {sockets: new Map([["s", page]])}, () => [B],
    {invite: async (...x) => { pushes.push(x); return true; }}, 5));
  return done.then(ok => ({ok, pushes: pushes.length, emitted: emitted.length}));
}

test("a friend in a game: neither invitation nor push, also when the game starts during the wait", async () => {
  assert.deepEqual(await direct({started: true}), {ok: false, pushes: 0, emitted: 0});
  assert.deepEqual(await direct({onEmit: ({other}) => { other.started = true; }}), {ok: false, pushes: 0, emitted: 1});
});

test("the room changed during the wait: no push for a started room or a friend already in it", async () => {
  assert.deepEqual(await direct({onEmit: ({mine}) => { mine.started = true; }}), {ok: false, pushes: 0, emitted: 1});
  assert.deepEqual(await direct({onEmit: ({mine}) => mine.players.push({seat: 1, userId: B})}), {ok: false, pushes: 0, emitted: 1});
  assert.deepEqual(await direct(), {ok: true, pushes: 1, emitted: 1});
});
