// «… hyri në dhomën …»: the recipient's own «Të gjitha njoftimet» is read
// before the push, whatever device is still subscribed. Fake OneSignal only.
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const path = require("path");
const { harness, until, wait } = require("./helpers/harness");
const { pushAllowed } = require("../pushNotify");

const A = "00000000-0000-0000-0000-00000000000a", B = "00000000-0000-0000-0000-00000000000b";

test("pushAllowed: no row = on, off = left out, unreadable = nobody (and reported)", async () => {
  const ask = (answer, ids = [A, B, B, null]) => {
    const reports = [];
    return pushAllowed(ids, { url: "http://db", key: "k", fetchFn: async (u) => { ask.url = u; return answer(); }, report: (...a) => reports.push(a) })
      .then((out) => ({ out, reports }));
  };
  const ok = (rows) => () => ({ ok: true, status: 200, json: async () => rows });
  assert.deepEqual((await ask(ok([]))).out, [A, B]);
  assert.match(ask.url, new RegExp(`user_id=in\\.\\(${A},${B}\\)$`));
  assert.deepEqual((await ask(ok([{ user_id: B, all_on: false }, { user_id: A, all_on: true }]))).out, [A]);
  assert.deepEqual((await ask(ok([]), [null])).out, []);
  for (const bad of [() => ({ ok: false, status: 403 }), ok(null), () => { throw new Error("down"); }]) {
    const r = await ask(bad);
    assert.equal(r.out, null);
    assert.equal(r.reports.length, 1);
    assert.doesNotMatch(JSON.stringify(r.reports), /0000/, "no account ids in the report");
  }
  assert.equal(await pushAllowed([A], { key: "" }), null);
});

test("joinRoom / findRoom: only accounts with notifications on get the push", async (t) => {
  const sent = [];
  const one = http.createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c));
    req.on("end", () => { sent.push(JSON.parse(body).include_aliases.external_id); res.end(JSON.stringify({ id: "n" })); });
  });
  await new Promise((r) => one.listen(0, r));
  const h = harness({ ONESIGNAL_APP_ID: "app", ONESIGNAL_REST_API_KEY: "key", ONESIGNAL_FAKE_URL: `http://127.0.0.1:${one.address().port}` },
    { nodeArgs: ["--require", path.join(__dirname, "helpers", "fakeOneSignal.js")] });
  await h.start();
  t.after(() => { h.stop(); one.close(); });
  h.answers = { macung_block_peers: () => [] };
  const join = async (p, event, data) => p.emit(event, { playerName: p.name, accessToken: "t-" + p.name, ...data });

  const on = h.player("on"), off = h.player("off"), x = h.player("x");
  h.pushOff = new Set();
  const { code } = await join(on, "createRoom", { tableId: 1 });
  await join(off, "joinRoom", { code });
  await until(() => sent.length === 1);
  assert.deepEqual(sent[0], [h.ids["t-on"]]);
  h.pushOff.add(h.ids["t-off"]);
  await join(x, "findRoom", { tableId: 1 });
  await until(() => sent.length === 2);
  assert.deepEqual(sent[1], [h.ids["t-on"]], "«off» switched notifications off");

  h.prefsDown = 503;
  const y = h.player("y");
  assert.equal((await join(y, "joinRoom", { code })).code, code, "joining does not depend on the push");
  await until(() => h.reports().some((r) => /preferences not readable/.test(JSON.stringify(r))));
  await wait(100);
  assert.equal(sent.length, 2);
});
