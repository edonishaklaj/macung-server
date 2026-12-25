const test = require("node:test");
const assert = require("node:assert/strict");
const {attachInvites} = require("../friendInvite");

test("only a waiting host can invite an accepted friend; recheck after lookup",async()=>{
  const code="ABCDEF", room={players:[{seat:0,userId:"a",name:"A"}],pending:[],host:0,tableId:1};
  const rooms = { [code]:room };
  const sent=[];
  const presence={sockets:new Map([["B",{userId:"b"}],["C",{userId:"c"}]])};
  const namespace={sockets:new Map(["B","C"].map(s=>[s,{connected:true,timeout(){return this;},emit:(e,d,ack)=>{sent.push([s,e,d]);ack(null,true);}}]))};
  function ask(uid,fetchPage,data={code,id:"b",offset:0}) {
    return new Promise(resolve=>attachInvites({connected:true,on:(event,fn)=>fn(data,resolve)},uid,rooms,presence,namespace,fetchPage));
  }
  assert.equal(await ask("x",()=>["b"]),false);
  assert.equal(await ask("a",()=>["c"]),false);
  assert.equal(await ask("a",()=>{room.started=true;return ["b"];}),false);
  room.started=false;
  assert.equal(await ask("a",()=>["b"]),true);
  assert.equal(await ask("a",()=>["b"]),false);
  assert.deepEqual(sent,[["B","gameInvite",{code,name:"A",tableId:1}]]);
});

test("real sockets: an invitation sends no hand, token or auto-join",async t=>{
  const {io}=require("socket.io-client");
  const {harness}=require("./helpers/harness");
  const h=harness({});
  await h.start();
  t.after(()=>h.stop());
  async function tab(token){
    const s=io(h.URL+"/presence",{auth:{token},transports:["websocket"],forceNew:true});
    h.sockets.push(s);
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error("presence unavailable")),4000);
      s.once("online",()=>{clearTimeout(timer);resolve();});
    });
    return s;
  }
  const a=await tab("t-A"), b=await tab("t-B");
  const host=h.player("A");
  const {code}=await host.emit("createRoom",{playerName:"A",accessToken:"t-A",tableId:3});
  h.friendPage=auth=>auth==="Bearer t-A"?[{id:h.ids["t-B"]}]:[];
  const notice=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error("missing invite")),4000);
    b.once("gameInvite",(data,shown)=>{clearTimeout(timer);shown(true);resolve(data);});
  });
  const sent=await a.timeout(3000).emitWithAck("inviteFriend",{code,id:h.ids["t-B"],offset:0});
  assert.equal(sent,true);
  assert.deepEqual(await notice,{name:"A",code,tableId:3});
  assert.equal(host.room.players.length,1);
  // Pika 92: opening the page may ask who wants «… sapo hyri online»; the invite itself calls nothing
  assert.deepEqual(h.rpc.filter(c=>c.fn!=="macung_push_online"),[]);
});
