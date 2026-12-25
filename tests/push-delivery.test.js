// Korrigjimet e pikës 92: një njoftim quhet i dërguar vetëm kur ofruesi e pranoi.
// OneSignal i simuluar (fetch i rremë) — asnjë Push i vërtetë nuk dërgohet.
const test = require("node:test");
const assert = require("node:assert/strict");
const {createPush, createOneSignal, LINK} = require("../pushNotify");
const {attachInvites} = require("../friendInvite");

const A = "00000000-0000-0000-0000-00000000000a";
const B = "00000000-0000-0000-0000-00000000000b";

function fakeFetch(answer) {
  const calls = [];
  const fn = async (url, opts) => { calls.push([url, JSON.parse(opts.body)]); return answer(opts); };
  fn.calls = calls;
  return fn;
}
const reply = (status, body) => ({ok: status >= 200 && status < 300, status, json: async () => body});

test("OneSignal: missing configuration sends nothing and is not a success", async () => {
  const f = fakeFetch(() => reply(200, {id: "x"}));
  const s = createOneSignal({appId: "", apiKey: "k", fetchFn: f});
  assert.equal(s.enabled(), false);
  assert.deepEqual(await s.send([B], "t", "m"), {ok: false, reason: "config"});
  assert.equal(f.calls.length, 0);
});

test("OneSignal: the provider's answer decides", async () => {
  const cases = [
    [() => reply(200, {id: "n-1"}), {ok: true, sent: 1}],
    [() => reply(200, {id: "", errors: ["All included players are not subscribed"]}), {ok: false, reason: "no_recipients"}],
    [() => reply(400, {errors: ["bad"]}), {ok: false, reason: "http_400"}],
    [() => reply(500, null), {ok: false, reason: "http_500"}],
    [() => { throw new Error("ECONNRESET"); }, {ok: false, reason: "error"}],
  ];
  for (const [answer, want] of cases) {
    const s = createOneSignal({appId: "app", apiKey: "k", fetchFn: fakeFetch(answer)});
    assert.deepEqual(await s.send([B], "t", "m", null, LINK.daily()), want);
  }
});

test("no_recipients is logged, without ids, names or text", async () => {
  const logged = [];
  const s = createOneSignal({appId: "app", apiKey: "k", fetchFn: fakeFetch(() => reply(200, {id: "", errors: ["x"]})), report: (...a) => logged.push(a)});
  await s.send([A, B], "Titulli", "Arbeni të ftoi", null, LINK.invite("ABCDEF"));
  assert.deepEqual(logged, [["WARNING", "push", "push not delivered: no subscribed device", {reason: "no_recipients", requested: 2}]]);
  const {report, recent} = require("../monitor");
  report(...logged[0]);
  const line = recent().at(-1);
  assert.equal(line.reason, "no_recipients");
  assert.equal(line.requested, 2);
});

test("OneSignal: a hung request times out without success", async () => {
  const hang = (url, opts) => new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const s = createOneSignal({appId: "app", apiKey: "k", fetchFn: hang, timeoutMs: 30});
  assert.deepEqual(await s.send([B], "t", "m"), {ok: false, reason: "timeout"});
});

test("OneSignal: no recipients, blocked or unchecked blocks → nothing sent", async () => {
  const f = fakeFetch(() => reply(200, {id: "x"}));
  assert.deepEqual(await createOneSignal({appId: "a", apiKey: "k", fetchFn: f}).send([], "t", "m"), {ok: false, reason: "no_targets"});
  assert.deepEqual(await createOneSignal({appId: "a", apiKey: "k", fetchFn: f, blockPeers: async () => null}).send([B], "t", "m", A), {ok: false, reason: "block_check"});
  assert.deepEqual(await createOneSignal({appId: "a", apiKey: "k", fetchFn: f, blockPeers: async () => new Set([B])}).send([B], "t", "m", A), {ok: false, reason: "blocked"});
  assert.equal(f.calls.length, 0);
});

test("push: disabled → no database claim, no success", async () => {
  const calls = [];
  const push = createPush({rpc: async n => { calls.push(n); return true; }, send: async () => ({ok: true}), enabled: () => false});
  assert.equal(await push.invite(A, B, "Arben", "ABCDEF"), false);
  assert.equal(await push.friendEvent(A, B, "request"), false);
  assert.equal(await push.rewards([A]), 0);
  assert.deepEqual(calls, []);
});

test("push: a refused send is never reported as sent", async () => {
  const push = createPush({rpc: async n => n === "macung_push_invite" ? true : n === "macung_push_friend_event" ? "Arben" : [B],
    send: async () => ({ok: false, reason: "http_400"})});
  assert.equal(await push.invite(A, B, "Arben", "ABCDEF"), false);
  assert.equal(await push.friendEvent(A, B, "accept"), false);
  assert.equal(await push.rewards([B]), 0);
  assert.equal(await push.cameOnline(A, new Set()), 0);
  const throwing = createPush({rpc: async () => true, send: async () => { throw new Error("x"); }});
  assert.equal(await throwing.invite(A, B, "Arben", "ABCDEF"), false);
  assert.equal(await throwing.invite(A, B, "Arben", "bad code"), false);
});

test("links open the right place in the app (never a room join)", () => {
  assert.equal(LINK.invite("ABCDEF"), "https://www.macung.com/?njoftim=ftese&dhoma=ABCDEF");
  assert.equal(LINK.request(), "https://www.macung.com/?njoftim=kerkesa");
  assert.equal(LINK.accept(), "https://www.macung.com/?njoftim=shoket");
  assert.equal(LINK.online(), "https://www.macung.com/?njoftim=shoket");
  assert.equal(LINK.daily(), "https://www.macung.com/?njoftim=bonusi");
  assert.equal(LINK.reward(), "https://www.macung.com/?njoftim=shperblimet");
});

// Invitations: one channel only, chosen by the server
function inviteSetup({online = false, playing = false, pushOk = true} = {}) {
  const code = "ABCDEF";
  const room = {players: [{seat: 0, userId: A, name: "Host"}], pending: [], host: 0, tableId: 1};
  const rooms = {[code]: room};
  if (playing) rooms.ZZZZZZ = {started: true, roundEnded: false, surrendered: new Set(), players: [{seat: 0, userId: B}], pending: []};
  const emitted = [], pushed = [];
  const presence = {sockets: new Map(online ? [["s1", {userId: B}]] : [])};
  const namespace = {sockets: new Map([["s1", {connected: true, timeout() { return this; }, emit: (e, data, ack) => { emitted.push([e, data]); ack(null, true); }}]])};
  const push = {invite: async (...a) => { pushed.push(a); return pushOk; }};
  const ask = () => new Promise(res => attachInvites({connected: true, on: (e, fn) => fn({code, id: B, offset: 0}, res)},
    A, rooms, presence, namespace, async () => [B], push));
  return {ask, emitted, pushed};
}

test("invite: friend with the game open → in-app only, no push", async () => {
  const s = inviteSetup({online: true});
  assert.equal(await s.ask(), true);
  assert.equal(s.emitted.length, 1);
  assert.equal(s.pushed.length, 0);
});

test("invite: offline friend → push only; refused push → no success", async () => {
  const s = inviteSetup();
  assert.equal(await s.ask(), true);
  assert.deepEqual([s.emitted.length, s.pushed.length], [0, 1]);
  const f = inviteSetup({pushOk: false});
  assert.equal(await f.ask(), false);
});

test("invite: a friend in an active game gets neither", async () => {
  const s = inviteSetup({online: true, playing: true});
  assert.equal(await s.ask(), false);
  assert.deepEqual([s.emitted.length, s.pushed.length], [0, 0]);
});
