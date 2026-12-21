// Pika 92: push notifications for friend events, rewards and the daily bonus.
const test = require("node:test");
const assert = require("node:assert/strict");
const {createPush, TEXT} = require("../pushNotify");
const {attachInvites, attachFriendPush} = require("../friendInvite");

const A = "00000000-0000-0000-0000-00000000000a";
const B = "00000000-0000-0000-0000-00000000000b";
const C = "00000000-0000-0000-0000-00000000000c";

function setup(answers = {}, opts = {}) {
  const calls = [], sent = [];
  const push = createPush({
    rpc: async (name, body) => { calls.push([name, body]); const a = answers[name]; return typeof a === "function" ? a(body) : a ?? null; },
    send: async (...args) => { sent.push(args); return {ok: true, sent: args[0].length}; },
    ...opts,
  });
  return {push, calls, sent};
}

test("the six texts match the spec", () => {
  assert.equal(TEXT.invite("Edonis"), "Edonis të ftoi për një lojë Maçung!");
  assert.equal(TEXT.request("Arbeni"), "Arbeni të dërgoi një kërkesë për shoqëri.");
  assert.equal(TEXT.accept("Valoni"), "Valoni e pranoi kërkesën tënde për shoqëri.");
  assert.equal(TEXT.online("Driloni"), "Driloni sapo hyri online.");
  assert.equal(TEXT.daily(), "Bonusi yt ditor është gati!");
  assert.equal(TEXT.reward(), "Urime! Një shpërblim i ri po të pret.");
});

test("friend events: only what the database confirms, name from the database", async () => {
  const {push, sent, calls} = setup({macung_push_friend_event: b => b.p_kind === "request" ? "Arben<script>" : null});
  assert.equal(await push.friendEvent(A, B, "request"), true);
  assert.deepEqual(sent[0].slice(0, 4), [[B], "Maçung", "Arbenscript të dërgoi një kërkesë për shoqëri.", A]);
  assert.equal(await push.friendEvent(A, B, "accept"), false);
  assert.equal(await push.friendEvent(A, B, "spam"), false);
  assert.equal(await push.friendEvent(A, A, "request"), false);
  assert.equal(await push.friendEvent(A, "not-an-id", "request"), false);
  assert.equal(sent.length, 1);
  assert.equal(calls.length, 2);
});

test("invite: the database decides; link opens the room", async () => {
  const {push, sent} = setup({macung_push_invite: b => b.p_recipient === B});
  assert.equal(await push.invite(A, B, "Edonis", "ABCDEF"), true);
  assert.equal(await push.invite(A, C, "Edonis", "ABCDEF"), false);
  assert.deepEqual(sent, [[[B], "Maçung 🃏", "Edonis të ftoi për një lojë Maçung!", A, "https://www.macung.com/?njoftim=ftese&dhoma=ABCDEF"]]);
});

test("came online: quiet after a refresh, friends in the app are skipped", async () => {
  let t = 1000000;
  const {push, sent, calls} = setup({macung_push_online: () => [{id: B, name: "Drilon"}]}, {now: () => t});
  assert.equal(await push.cameOnline(A, new Set([A, C])), 1);
  assert.deepEqual(calls[0], ["macung_push_online", {p_user: A, p_exclude: [C]}]);
  assert.equal(sent[0][2], "Drilon sapo hyri online.");
  push.wentOffline(A);
  t += 60000; // refresh / short drop
  assert.equal(await push.cameOnline(A, new Set()), 0);
  push.wentOffline(A);
  t += 31 * 60000;
  assert.equal(await push.cameOnline(A, new Set()), 1);
  assert.equal(calls.length, 2);
});

test("rewards and daily bonus", async () => {
  const {push, sent, calls} = setup({macung_push_reward_due: [B], macung_push_daily_due: [A, "x"]});
  assert.equal(await push.rewards([B, B, "bad"]), 1);
  assert.deepEqual(calls[0][1], {p_users: [B]});
  assert.equal(sent[0][2], "Urime! Një shpërblim i ri po të pret.");
  assert.equal(await push.dailyTick(new Date("2026-12-21T02:00:00Z")), 0, "not at night (03:00 Zurich)");
  assert.equal(await push.dailyTick(new Date("2026-12-21T11:00:00Z")), 1);
  assert.deepEqual(sent[1].slice(0, 3), [[A], "Maçung 🎁", "Bonusi yt ditor është gati!"]);
});

test("database down: nothing sent, nothing thrown", async () => {
  const {push, sent} = setup({}, {rpc: async () => { throw new Error("down"); }});
  assert.equal(await push.friendEvent(A, B, "request"), false);
  assert.equal(await push.rewards([A]), 0);
  assert.equal(await push.cameOnline(A, new Set()), 0);
  assert.equal(sent.length, 0);
});

test("invite to a friend without the game open → push, still rate limited", async () => {
  const code = "ABCDEF", room = {players: [{seat: 0, userId: A, name: "Edonis"}], pending: [], host: 0, tableId: 1};
  const pushes = [];
  const push = {invite: async (...a) => { pushes.push(a); return true; }};
  const presence = {sockets: new Map()}, namespace = {sockets: new Map()};
  const ask = () => new Promise(resolve => attachInvites({connected: true, on: (e, fn) => fn({code, id: B, offset: 0}, resolve)},
    A, {[code]: room}, presence, namespace, () => [B], push));
  assert.equal(await ask(), true);
  assert.deepEqual(pushes, [[A, B, "Edonis", code]]);
  assert.equal(await ask(), false, "same friend again within a minute");
  assert.equal(pushes.length, 1);
});

test("friendPush socket event: validated and throttled", async () => {
  const seen = [];
  const handlers = {};
  const socket = {connected: true, on: (e, fn) => { handlers[e] = fn; }};
  attachFriendPush(socket, A, {friendEvent: async (...a) => { seen.push(a); return true; }});
  const emit = data => new Promise(resolve => handlers.friendPush(data, resolve));
  assert.equal(await emit({id: B, kind: "hack"}), false);
  assert.equal(await emit({id: A, kind: "request"}), false);
  assert.equal(await emit({id: B, kind: "request"}), true);
  assert.equal(await emit({id: B, kind: "accept"}), false, "throttled");
  assert.deepEqual(seen, [[A, B, "request"]]);
});
