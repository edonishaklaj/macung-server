// Pika 92 (korrigjim): dy klientë lokalë + OneSignal i simuluar.
// Shoku me lojën hapur (faqja konfirmon) merr ftesë brenda aplikacionit (pa Push); shoku offline
// merr vetëm Push; një refuzim i OneSignal nuk jep sukses.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const {io} = require("socket.io-client");
const {harness} = require("./helpers/harness");

function fakeOneSignal() {
  const f = {calls: [], answer: () => [200, {id: "notif-1"}]};
  f.server = http.createServer((req, res) => {
    let body = ""; req.on("data", c => body += c);
    req.on("end", () => {
      f.calls.push({url: req.url, auth: req.headers.authorization, body: JSON.parse(body || "{}")});
      const [status, out] = f.answer();
      res.writeHead(status, {"Content-Type": "application/json"}); res.end(JSON.stringify(out));
    });
  });
  return f;
}

test("two local clients: one channel per invitation, provider answer checked", async t => {
  const one = fakeOneSignal();
  await new Promise(r => one.server.listen(0, r));
  const h = harness({ONESIGNAL_APP_ID: "test-app", ONESIGNAL_REST_API_KEY: "test-key",
    ONESIGNAL_FAKE_URL: `http://127.0.0.1:${one.server.address().port}`},
    {nodeArgs: ["--require", path.join(__dirname, "helpers", "fakeOneSignal.js")]});
  await h.start();
  t.after(() => { h.stop(); one.server.close(); });
  h.answers = {macung_block_peers: () => [], macung_push_invite: () => true};

  async function tab(token) {
    const s = io(h.URL + "/presence", {auth: {token}, transports: ["websocket"], forceNew: true});
    h.sockets.push(s);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("presence unavailable")), 4000);
      s.once("online", () => { clearTimeout(timer); resolve(); });
    });
    return s;
  }
  const a = await tab("t-A");
  const b = await tab("t-B");           // client 2: the game is open
  const host = h.player("A");
  const {code} = await host.emit("createRoom", {playerName: "A", accessToken: "t-A", tableId: 3});
  const cId = "00000000-0000-4000-8000-00000000c0c0";
  h.friendPage = auth => auth === "Bearer t-A" ? [{id: h.ids["t-B"]}, {id: cId}] : [];

  // 1. B has the game open → in-app only, OneSignal not called
  const notice = new Promise(r => b.once("gameInvite", (data, shown) => { shown(true); r(data); }));
  assert.equal(await a.timeout(3000).emitWithAck("inviteFriend", {code, id: h.ids["t-B"], offset: 0}), true);
  assert.deepEqual(await notice, {name: "A", code, tableId: 3});
  assert.equal(one.calls.length, 0);

  // 2. C is offline → Push only, link reconfirms the room (no auto-join)
  await new Promise(r => setTimeout(r, 1600)); // the server's 1.5 s invite pace
  assert.equal(await a.timeout(3000).emitWithAck("inviteFriend", {code, id: cId, offset: 0}), true);
  assert.equal(one.calls.length, 1);
  assert.deepEqual(one.calls[0].body.include_aliases, {external_id: [cId]});
  assert.equal(one.calls[0].body.url, `https://www.macung.com/?njoftim=ftese&dhoma=${code}`);
  assert.equal(one.calls[0].auth, "Basic test-key");

  // 3. OneSignal refuses → the host sees no success
  h.answers.macung_push_invite = () => true;
  one.answer = () => [400, {errors: ["invalid"]}];
  const dId = "00000000-0000-4000-8000-00000000d0d0";
  h.friendPage = auth => auth === "Bearer t-A" ? [{id: h.ids["t-B"]}, {id: cId}, {id: dId}] : [];
  await new Promise(r => setTimeout(r, 1600));
  assert.equal(await a.timeout(3000).emitWithAck("inviteFriend", {code, id: dId, offset: 0}), false);

  // 4. subscribed nobody (id "") → no success either
  one.answer = () => [200, {id: "", errors: ["All included players are not subscribed"]}];
  const eId = "00000000-0000-4000-8000-00000000e0e0";
  h.friendPage = auth => auth === "Bearer t-A" ? [{id: eId}] : [];
  await new Promise(r => setTimeout(r, 1600));
  assert.equal(await a.timeout(3000).emitWithAck("inviteFriend", {code, id: eId, offset: 0}), false);
  assert.equal(one.calls.length, 3);
});
