// Pika 59: public profile from a table / waiting room, friend request from a
// table, the friend status rule and invitations from a profile.
const test = require("node:test");
const assert = require("node:assert/strict");
const {harness} = require("./helpers/harness");
const {publicView, statusOf} = require("../publicProfile");
const {attachInvites} = require("../friendInvite");

const wait = ms => new Promise(r => setTimeout(r, ms));

test("table profile: seat → public fields only, game untouched", async t => {
  const h = harness({DEAL_STEP_MS:"0", DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(() => h.stop());
  const [a, b] = await h.table(2);
  const outsider = h.player("Outside");
  const ask = (p, data) => p.s.timeout(4000).emitWithAck("tableProfile", {code:a.code, ...data});
  const turn = a.state.current, hand = JSON.stringify(b.state.hand), before = b.events.length;

  const view = await ask(a, {seat:b.seat});
  assert.deepEqual(view, {name:"Blerim", icon:"star", relation:"none",
    stats:{wins:3, losses:1, macung:1, kent:2, surrenders:0}});
  const call = h.rpc.find(c => c.fn === "macung_server_public_profile");
  assert.deepEqual(call.body, {p_actor:h.ids["t-"+a.name], p_player:h.ids["t-"+b.name]});
  // never an email, balance or account id, and no status for a non-friend
  assert.ok(!JSON.stringify(view).includes("@") && !("balance" in view) && !("id" in view) && !("status" in view));

  await wait(450);
  assert.equal(await ask(outsider, {seat:b.seat}), null);       // not in the room
  await wait(450);
  assert.equal(await ask(a, {seat:a.seat}), null);              // own seat
  await wait(450);
  assert.equal(await ask(a, {seat:3}), null);                   // empty seat
  await wait(450);
  assert.equal(await ask(a, {seat:"1"}), null);                 // not a seat number

  // a friend: status "playing" while the round runs
  await wait(450);
  h.profile = () => [{name:"Blerim", icon:null, wins:0, losses:0, macung:0, kent:0, surrenders:0, relation:"friends"}];
  assert.equal((await ask(a, {seat:b.seat})).status, "playing");
  // blocked by them: no row → null
  await wait(450);
  h.profile = () => [];
  assert.equal(await ask(a, {seat:b.seat}), null);

  // the other player is told nothing, the round goes on unchanged
  await wait(100);
  assert.deepEqual(b.events.slice(before).map(e => e.ev).filter(ev => ev !== "gameUpdate"), []);
  assert.equal(JSON.stringify(b.state.hand), hand);
  assert.equal(a.state.current, turn);
});

test("table friend: request through the server, answers checked", async t => {
  const h = harness({DEAL_STEP_MS:"0", DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(() => h.stop());
  const [a, b] = await h.table(2);
  const send = (p, seat) => p.s.timeout(4000).emitWithAck("tableFriend", {code:a.code, seat});
  assert.equal(await send(a, b.seat), "sent");
  assert.deepEqual(h.rpc.find(c => c.fn === "macung_server_friend").body,
    {p_actor:h.ids["t-"+a.name], p_player:h.ids["t-"+b.name]});
  assert.equal(await send(a, b.seat), null);                    // 1.5 s pause
  await wait(1550);
  h.friend = () => "something else";
  assert.equal(await send(a, b.seat), null);
  await wait(1550);
  h.friend = () => "friends";
  assert.equal(await send(b, a.seat), "friends");
});

test("waiting room: a seat before the start opens the profile too", async t => {
  const h = harness({});
  await h.start();
  t.after(() => h.stop());
  const a = h.player("A"), b = h.player("B");
  const {code, seat} = await a.emit("createRoom", {playerName:"A", tableId:1, accessToken:"t-A"});
  const rb = await b.emit("joinRoom", {playerName:"B", code, accessToken:"t-B"});
  const view = await b.s.timeout(4000).emitWithAck("tableProfile", {code, seat});
  assert.equal(view.name, "Blerim");
  assert.notEqual(rb.seat, seat);
});

test("publicView: whitelist, numbers, blocked has no stats, status only for friends", () => {
  assert.equal(publicView(null), null);
  assert.equal(publicView({name:"X", relation:"admin"}), null);
  const v = publicView({name:"  ", icon:"<script>".repeat(10), wins:-2, losses:"4", macung:1.5, kent:null,
    surrenders:2, relation:"none", email:"a@b.c"}, "online");
  assert.deepEqual(v, {name:"Lojtar", icon:null, relation:"none", stats:{wins:0, losses:4, macung:0, kent:0, surrenders:2}});
  assert.deepEqual(publicView({name:"Y", relation:"blocked", wins:5}, "online"),
    {name:"Y", icon:null, relation:"blocked", stats:null});
  assert.equal(publicView({name:"Z", relation:"friends"}, "playing").status, "playing");
  assert.equal(publicView({name:"Z", relation:"friends"}, "hacked").status, undefined);
});

test("statusOf: playing only during a running round", () => {
  const presence = {sockets:new Map([["s", {userId:"u1"}]])};
  const rooms = {R:{started:true, roundEnded:false, surrendered:new Set(), players:[{userId:"u2", seat:0}]}};
  assert.equal(statusOf("u1", presence, rooms), "online");
  assert.equal(statusOf("u2", presence, rooms), "playing");
  rooms.R.roundEnded = true;
  assert.equal(statusOf("u2", presence, rooms), "online");
  assert.equal(statusOf("u3", presence, rooms), "offline");
});

test("invite from a profile: no page offset → the database decides", async () => {
  const code = "ABCDEF", room = {players:[{seat:0, userId:"a", name:"A"}], pending:[], host:0, tableId:1};
  const sent = [];
  const presence = {sockets:new Map([["B", {userId:"b"}]])};
  const namespace = {sockets:new Map([["B", {connected:true, emit:(...x) => sent.push(x)}]])};
  const ask = (isFriend, data) => new Promise(resolve => attachInvites({connected:true, on:(e, fn) => fn(data, resolve)},
    "a", {[code]:room}, presence, namespace, () => { throw new Error("no page"); }, isFriend));
  assert.equal(await ask(async () => false, {code, id:"b"}), false);
  assert.equal(await ask(async () => null, {code, id:"b"}), false);
  assert.equal(await ask(async () => true, {code, id:"b", offset:"x"}), false);
  assert.equal(await ask(async () => true, {code, id:"b"}), true);
  assert.equal(sent.length, 1);
});

test("profile status over /presence: friends only, checked with the caller's token", async t => {
  const {io} = require("socket.io-client");
  const h = harness({});
  await h.start();
  t.after(() => h.stop());
  const s = io(h.URL + "/presence", {auth:{token:"t-A"}, transports:["websocket"], forceNew:true});
  h.sockets.push(s);
  await new Promise(r => s.once("online", r));
  const id = "00000000-0000-4000-8000-0000000000ff";
  assert.equal(await s.timeout(4000).emitWithAck("profileStatus", {id}), null);       // relation none
  await wait(550);
  h.profile = () => [{name:"F", relation:"friends"}];
  assert.equal(await s.timeout(4000).emitWithAck("profileStatus", {id}), "offline");
  await wait(550);
  assert.equal(await s.timeout(4000).emitWithAck("profileStatus", {id:"not-an-id"}), null);
  assert.ok(h.rpc.some(c => c.fn === "macung_public_profile" && c.body.p_player === id));
});
