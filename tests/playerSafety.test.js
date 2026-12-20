const test = require("node:test");
const assert = require("node:assert/strict");
const {harness,until} = require("./helpers/harness");
const {blockPeers} = require("../playerSafety");

const wait = ms => new Promise(r => setTimeout(r, ms));

test("table report: server resolves the seat, adds room/game ids, tells nobody else", async t=>{
  const h=harness({DEAL_STEP_MS:"0",DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(()=>h.stop());
  const [a,b]=await h.table(2);
  const outsider=h.player("Outside");
  const send=(p,data)=>p.s.timeout(4000).emitWithAck("playerSafety",{code:a.code,...data});
  const before=b.events.length;
  assert.equal(await send(outsider,{seat:b.seat,action:"cheating"}),false);
  assert.equal(await send(a,{seat:a.seat,action:"cheating"}),false);           // self
  assert.equal(await send(a,{seat:b.seat,action:"free text"}),false);           // unknown reason
  assert.equal(await send(a,{seat:3,action:"cheating"}),false);                 // empty seat
  assert.equal(await send(a,{seat:b.seat,action:"collusion",text:"x",target:"id"}),"reported");
  const call=h.rpc.find(c=>c.fn==="macung_server_safety");
  assert.deepEqual(call.body,{p_actor:h.ids["t-"+a.name],p_player:h.ids["t-"+b.name],p_action:"collusion",
    p_room:a.code,p_game:call.body.p_game,p_round:1});
  assert.equal(typeof call.body.p_game,"string");
  assert.equal(await send(a,{seat:b.seat,action:"block"}),false);               // 3-second pause
  await wait(3050);
  const state=JSON.stringify(b.state.hand);
  assert.equal(await send(a,{seat:b.seat,action:"block"}),"block");
  await wait(200);
  // the reported/blocked player gets no event, and the game goes on unchanged
  assert.deepEqual(b.events.slice(before).map(e=>e.ev).filter(ev=>ev!=="gameUpdate"),[]);
  assert.equal(JSON.stringify(b.state.hand),state);
  assert.equal(a.state.roundNum,1);
});

test("table report: a database refusal is not a confirmation",async t=>{
  const h=harness({DEAL_STEP_MS:"0",DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(()=>h.stop());
  const [a,b]=await h.table(2);
  h.safety=()=>"limit";
  assert.equal(await a.s.timeout(4000).emitWithAck("playerSafety",{code:a.code,seat:b.seat,action:"abuse"}),"limit");
  await wait(3050);
  h.safety=()=>"something else";
  assert.equal(await a.s.timeout(4000).emitWithAck("playerSafety",{code:a.code,seat:b.seat,action:"abuse"}),false);
});

test("block peers: only valid ids, unknown on failure",async()=>{
  const ok=async()=>({ok:true,json:async()=>[{id:"00000000-0000-4000-8000-000000000001"},{id:"bad"}]});
  assert.equal(await blockPeers("u",ok),null); // no service key in tests: unknown, so no push
  assert.deepEqual([...await blockPeers(null,ok)],[]);
});
