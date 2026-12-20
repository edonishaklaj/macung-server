const test = require("node:test");
const assert = require("node:assert/strict");
const {harness,until} = require("./helpers/harness");

test("only seated players send fixed emoji to this round; no cards or arbitrary text", async t=>{
  const h=harness({DEAL_STEP_MS:"0",DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(()=>h.stop());
  const [a,b]=await h.table(2);
  const c=h.player("Outside");
  const request={code:a.code,roundNum:a.state.roundNum,emoji:"👏",seat:3,text:"private",hand:a.hand};
  const send=(p,data)=>p.s.timeout(2500).emitWithAck("reaction",data);
  assert.equal(a.state.reactions,true);
  assert.equal(await send(c,request),false);
  assert.equal(await send(a,{...request,emoji:"custom"}),false);
  assert.equal(await send(a,{...request,roundNum:0}),false);
  assert.equal(await send(a,request),true);
  await until(()=>b.saw("reaction").length===1);
  assert.equal(await send(a,request),false);
  assert.deepEqual(b.saw("reaction")[0].data,{seat:0,roundNum:1,emoji:"👏"});
  assert.equal(c.saw("reaction").length,0);
  assert.deepEqual(h.rpc,[]);
});

test("fixed phrases share the emoji cooldown, custom text is never relayed",async t=>{
  const h=harness({DEAL_STEP_MS:"0",DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(()=>h.stop());
  const [a,b]=await h.table(2);
  const send=data=>b.s.timeout(3000).emitWithAck("reaction",{code:b.code,roundNum:b.state.roundNum,...data});
  assert.equal(b.state.quickMessages,true);
  assert.equal(await send({phrase:"hello",emoji:"👍"}),false);
  assert.equal(await send({phrase:"arbitrary text"}),false);
  assert.equal(await send({phrase:"goodLuck",text:"ignored",seat:0}),true);
  await until(()=>a.saw("reaction").length===1);
  assert.deepEqual(a.saw("reaction")[0].data,{roundNum:1,seat:b.seat,phrase:"goodLuck"});
  assert.equal(await send({emoji:"👍"}),false);
  assert.deepEqual(h.rpc,[]);
});

test("all 12 table emoji are accepted, one per player every 2 seconds",async t=>{
  const h=harness({DEAL_STEP_MS:"0",DEAL_TAIL_MS:"0"});
  await h.start();
  t.after(()=>h.stop());
  const [a,b]=await h.table(2);
  const send=(p,emoji)=>p.s.timeout(3000).emitWithAck("reaction",{code:a.code,roundNum:a.state.roundNum,emoji});
  assert.equal(await send(a,"🤝"),false); // removed from the list
  assert.equal(await send(a,"🔥"),true);
  assert.equal(await send(a,"🤦"),false); // inside the 2-second pause
  assert.equal(await send(b,"❤️"),true);  // the pause is per player
  await new Promise(r=>setTimeout(r,2050));
  assert.equal(await send(a,"🤦"),true);
  await until(()=>b.saw("reaction").length===3);
  assert.deepEqual(b.saw("reaction").map(e=>e.data.emoji),["🔥","❤️","🤦"]);
  assert.deepEqual(a.saw("reaction").map(e=>[e.data.seat,e.data.emoji]),[[0,"🔥"],[b.seat,"❤️"],[0,"🤦"]]);
  for(const emoji of ["😂","😍","😡","😢","😎","👏","🤣","😮","👍"]){
    await new Promise(r=>setTimeout(r,2010));
    assert.equal(await send(a,emoji),true,emoji);
  }
  assert.deepEqual(h.rpc,[]);
});
