const test = require("node:test");
const assert = require("node:assert/strict");
const {statuses, attachFriends} = require("../friendPresence");

test("private status: only listed friends, no rooms, no private cards, no counts changed",()=>{
  const presence = {sockets:new Map([["s",{userId:"a"}],["x",{userId:"x"}]])};
  const room = {started:true, surrendered:new Set([3]),players:[
    {userId:"b",seat:1,hand:["private"]},{userId:"c",seat:2,disconnected:true},{userId:"d",seat:3}]};
  assert.deepEqual(statuses(["a","b","c","d"],presence,{room}),[
    {id:"a",status:"online"},{id:"b",status:"playing"},{id:"c",status:"offline"},{id:"d",status:"online"}]);
  room.roundEnded=true;
  assert.equal(statuses(["b"],presence,{room})[0].status,"online");
});
test("private acknowledgement rejects arbitrary ids, repeated requests and failed lookups",async()=>{
  let fn, calls=0;
  const socket={connected:true,on(name,handler){assert.equal(name,"friendStatus");fn=handler;}};
  const request=offset=>new Promise(resolve=>fn(offset,resolve));
  const bind=callback=>attachFriends(socket,{sockets:new Map()},{},callback);
  bind(async offset=>{calls++;assert.equal(offset,20);return ["a"];});
  assert.equal(await request(["x"]),null);
  assert.deepEqual(await request(20),[{id:"a",status:"offline"}]);
  assert.equal(await request(20),null);
  assert.equal(calls,1);
  bind(async()=>{throw new Error("unavailable");});
  assert.equal(await request(0),null);
});

test("presence namespace uses the caller JWT, keeps the public event anonymous", async t=>{
  const {io}=require("socket.io-client");
  const {harness}=require("./helpers/harness");
  const h=harness({PRESENCE_THROTTLE_MS:"20"});
  await h.start();
  t.after(()=>h.stop());
  let request;
  h.friendPage=(auth,body)=>{
    request={auth,body};
    return [{id:h.ids["t-B"],name:"Private"}];
  };
  async function tab(token) {
    const s=io(h.URL+"/presence",{auth:{token},transports:["websocket"],forceNew:true});
    h.sockets.push(s);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("presence unavailable")),4000);
      s.once("online",data=>{clearTimeout(timer);resolve(data);});
    }).then(data=>assert.deepEqual(Object.keys(data),["players"]));
    return s;
  }
  await tab("t-B");
  const a=await tab("t-A");
  // The public count may reach this page while its account is still being
  // checked; questions are answered only after that, so ask until then.
  let result;
  for(let i=0;!result&&i<20;i++) result=await a.timeout(300).emitWithAck("friendStatus",0).catch(()=>null);
  assert.deepEqual(request,{auth:"Bearer t-A",body:{p_offset:0}});
  assert.deepEqual(result,[{id:h.ids["t-B"],status:"online"}]);
});
