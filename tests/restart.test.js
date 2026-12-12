const test=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {roomStore,matches}=require('../roomStore');
const {WebSocket}=require('ws');
function temp(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'macung-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  return dir;
}
async function start(t,dir,grace=60000){
  const child=spawn(process.execPath,['server.js'],{cwd:path.join(__dirname,'..'),
    env:{PORT:'0',ROOM_STATE_DIR:dir,RECONNECT_GRACE_MS:String(grace)},stdio:['ignore','pipe','inherit']});
  t.after(()=>{if(child.exitCode===null) child.kill()});
  const [data]=await once(child.stdout,'data');
  const port=Number(String(data).match(/port (\d+)/)[1]);
  return {port,stop:async()=>{child.kill('SIGKILL');await once(child,'exit')}};
}
// Exercise real Engine.IO + Socket.IO frames against local guest accounts only.
async function client(port){
  const ws=new WebSocket('ws://127.0.0.1:'+port+'/socket.io/?EIO=4&transport=websocket');
  const queue=[],waiting=new Map();
  function next(key){
    const i=queue.findIndex(x=>x.key===key);
    if(i>=0) return Promise.resolve(queue.splice(i,1)[0].value);
    return new Promise(resolve=>waiting.set(key,resolve));
  }
  ws.on('message',buf=>{
    const s=String(buf);
    if(s.startsWith('0')) return ws.send('40');
    if(s==='2') return ws.send('3');
    const [key,value]=s.startsWith('42')?JSON.parse(s.slice(2)):
      s.startsWith('431')?['ack',JSON.parse(s.slice(3))[0]]:['connected',null];
    if(waiting.has(key)){waiting.get(key)(value);waiting.delete(key)}
    else queue.push({key,value});
  });
  await next('connected');
  return {next,send:(name,body)=>ws.send('42'+JSON.stringify([name,body])),
    ack:(name,body)=>{ws.send('421'+JSON.stringify([name,body]));return next('ack')}};
}
test('real process kill preserves hands, turn, pending seat and deck without replaying a draw',{timeout:12000},async t=>{
  const dir=temp(t),one=await start(t,dir);
  const a=await client(one.port),b=await client(one.port);
  const host=await a.ack('createRoom',{playerName:'Ada',tableId:1});
  const {code}=host;
  const other=await b.ack('joinRoom',{code,playerName:'Ben'});
  a.send('startGame',{code});
  const cards=(await a.next('yourHand')).hand;
  assert.equal(cards.length,15);
  assert.equal((await b.next('yourHand')).hand.length,14);
  await b.next('gameUpdate');
  a.send('discardCard',{code,cardIdx:cards.findIndex(c=>!c.isJoker)});
  await b.next('gameUpdate');await b.next('yourHand');await a.next('yourHand');
  b.send('drawDeck',{code});
  const state=await b.next('gameUpdate'),hand=await b.next('yourHand'),first=await a.next('yourHand');
  assert.equal(hand.hand.length,15);
  const c=await client(one.port);
  const pending=await c.ack('joinRoom',{code,playerName:'Cia'});
  assert.equal(pending.pending,true);
  await one.stop();
  const raw=fs.readFileSync(path.join(dir,code+'.json'),'utf8');
  assert.ok(!raw.includes(host.token));
  const two=await start(t,dir),x=await client(two.port),y=await client(two.port),z=await client(two.port);
  assert.ok((await x.ack('rejoinRoom',{code,token:'invalid'})).error);
  for(const [socket,seat] of [[x,host],[y,other],[z,pending]]){
    const result=await socket.ack('rejoinRoom',{code,token:seat.token});
    assert.equal(result.seat,seat.seat);
    assert.equal(result.pending,seat.pending);
  }
  assert.deepEqual(await x.next('yourHand'),first);
  assert.deepEqual(await y.next('yourHand'),hand);
  assert.deepEqual(await y.next('gameUpdate'),state);
  y.send('drawDeck',{code});
  y.send('discardCard',{code,cardIdx:hand.hand.findIndex(c=>!c.isJoker)});
  assert.equal((await y.next('yourHand')).hand.length,14);
  assert.equal((await y.next('gameUpdate')).current,host.seat);
  await two.stop();
});
test('reject stale, damaged, paid and in-flight checkpoints; keep settled surrender amounts',t=>{
  const dir=temp(t),store=roomStore(dir),code='ABCDE2',file=path.join(dir,code+'.json');
  const r={code,players:[0,1,2].map(seat=>({seat,hand:[],token:'test'+seat})),pending:[],
    started:true,current:0,phase:'draw',deck:[],discard:[],surrendered:new Set([1]),
    drawnSeats:new Set([2]),surrenderDebits:{1:30}};
  store.save(r);
  const [saved]=store.load();
  assert.equal(saved.surrenderDebits[1],30);
  assert.ok(saved.surrendered.has(1)&&saved.drawnSeats.has(2)&&matches(saved.players[1],'test1'));
  fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file)),time:0}));
  assert.deepEqual(store.load(),[]);
  fs.writeFileSync(file,'{');
  assert.deepEqual(store.load(),[]);
  store.save(r);store.save({...r,roundEnded:true});assert.deepEqual(store.load(),[]);
  store.save(r);store.save({...r,surrenderDebits:{1:Promise.resolve(30)}});assert.deepEqual(store.load(),[]);
});
test('no returning players: expire the room and refuse a late rejoin',{timeout:8000},async t=>{
  const dir=temp(t),one=await start(t,dir);
  const a=await client(one.port),b=await client(one.port);
  const {code,token}=await a.ack('createRoom',{playerName:'Ada',tableId:1});
  await b.ack('joinRoom',{code,playerName:'Ben'});
  a.send('startGame',{code});
  await a.next('yourHand');
  await one.stop();
  assert.ok(fs.existsSync(path.join(dir,code+'.json')));
  const two=await start(t,dir,100);
  await new Promise(resolve=>setTimeout(resolve,250));
  const x=await client(two.port);
  assert.ok((await x.ack('rejoinRoom',{code,token})).error);
  assert.ok(!fs.existsSync(path.join(dir,code+'.json')));
  await two.stop();
});
test('second restart uses the latest save even after ten minutes',t=>{
  const dir=temp(t),store=roomStore(dir),code='ABCDE3';
  const clock=t.mock.method(Date,'now',()=>1000000);
  store.save({code,players:[0,1].map(seat=>({seat,hand:[],token:'test'+seat})),
    pending:[],started:true,current:0,phase:'draw',deck:[],discard:[],surrenderDebits:{}});
  clock.mock.mockImplementation(()=>1500000);
  const [room]=store.load();
  room.current=1;
  store.save(room);
  clock.mock.mockImplementation(()=>1700000);
  assert.equal(store.load()[0]?.current,1);
});
