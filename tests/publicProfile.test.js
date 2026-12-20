const test = require("node:test");
const assert = require("node:assert/strict");
const {harness} = require("./helpers/harness");

const wait = ms => new Promise(r => setTimeout(r, ms));
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

test("public profile at the table: public fields only, no ids, the game goes on", async t => {
  const h = harness({DEAL_STEP_MS:"0", DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(() => h.stop());
  const [a, b] = await h.table(2);
  const outsider = h.player("Outside");
  const ask = (p, data) => p.s.timeout(4000).emitWithAck("publicProfile", {code:a.code, ...data});
  const before = {round:a.state.roundNum, current:a.state.current, hand:JSON.stringify(b.state.hand), bEvents:b.events.length};
  assert.equal(await ask(outsider, {seat:b.seat}), false);       // not at the table
  assert.equal(await ask(a, {seat:a.seat}), false);              // own seat
  assert.equal(await ask(a, {seat:3}), false);                   // empty seat
  assert.equal(await ask(a, {seat:"1"}), false);
  await wait(750);
  const prof = await ask(a, {seat:b.seat, id:"x"});
  assert.deepEqual(prof, {name:b.name, icon:null, wins:63, losses:37, macungWins:5, kentWins:58, surrenders:9,
    friendship:"none", status:"playing"});
  assert.doesNotMatch(JSON.stringify(prof), UUID);
  const call = h.rpc.find(c => c.fn === "macung_server_public_profile");
  assert.deepEqual(call.body, {p_viewer:h.ids["t-"+a.name], p_player:h.ids["t-"+b.name]});
  await wait(200);
  // nobody else is told, and the round is untouched
  assert.deepEqual(b.events.slice(before.bEvents).map(e => e.ev).filter(ev => ev !== "gameUpdate"), []);
  assert.equal(a.state.roundNum, before.round);
  assert.equal(a.state.current, before.current);
  assert.equal(JSON.stringify(b.state.hand), before.hand);
});

test("public profile: a blocked pair looks like no profile, failures are not data", async t => {
  const h = harness({DEAL_STEP_MS:"0", DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(() => h.stop());
  const [a, b] = await h.table(2);
  const ask = () => a.s.timeout(4000).emitWithAck("publicProfile", {code:a.code, seat:b.seat});
  h.profile = () => [];
  assert.deepEqual(await ask(), {unavailable:true});
  await wait(750);
  h.profile = () => ({error:"x"});
  assert.equal(await ask(), false);
  await wait(750);
  h.profile = () => [{name:"N", icon:"🦊", wins:"4", losses:-2, macung_wins:"x", kent_wins:1, surrenders:null, friendship:"owner", id:"secret"}];
  assert.deepEqual(await ask(), {name:b.name, icon:"🦊", wins:4, losses:0, macungWins:0, kentWins:1, surrenders:0,
    friendship:"none", status:"playing"});
});

test("friend request by seat: account ids stay on the server", async t => {
  const h = harness({DEAL_STEP_MS:"0", DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(() => h.stop());
  const [a, b] = await h.table(2);
  const outsider = h.player("Outside");
  const friend = (p, seat) => p.s.timeout(4000).emitWithAck("tableFriend", {code:a.code, seat});
  assert.equal(await friend(outsider, b.seat), false);
  assert.equal(await friend(a, a.seat), false);
  assert.equal(await friend(a, b.seat), "sent");
  assert.deepEqual(h.rpc.find(x => x.fn === "macung_server_friend").body,
    {p_actor:h.ids["t-"+a.name], p_player:h.ids["t-"+b.name]});
  assert.equal(await friend(a, b.seat), false);                  // pause between requests
  await wait(1550);
  h.friend = () => "nonsense";
  assert.equal(await friend(a, b.seat), false);
});
