// Single server, private persistent directory. Never store socket IDs, timers
// or raw reconnect credentials. A round awaiting an account debit is unsafe
// to replay, so the previous checkpoint is invalidated before the debit.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const codePattern=/^[A-Z2-9]{6}$/;

function roomStore(dir){
  if(!dir) return {save(){},drop(){},load:()=>[]};
  if(!path.isAbsolute(dir)) throw Error('ROOM_STATE_DIR must be an absolute private path');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=code=>path.join(dir,code+'.json');
  function drop(code){
    if(codePattern.test(code)) fs.rmSync(file(code),{force:true});
  }
  function save(room){
    const {code,players,pending,leavers=[],surrenderDebits,...state}=room;
    if(!codePattern.test(code)) throw Error('Invalid room code');
    if(!room.started||room.roundEnded||players.length<2||
       Object.values(surrenderDebits).some(v=>typeof v!=='number')) return drop(code);
    const seat=({seat,name,userId,hand,token,tokenHash})=>({
      seat,name,userId,hand,tokenHash:token?hash(token):tokenHash
    });
    const data=JSON.stringify({version:1,time:Date.now(),code,...state,
      players:players.map(seat),pending:pending.map(seat),
      leavers:leavers.map(({seat,userId})=>({seat,userId})),surrenderDebits
    },(k,v)=>k.endsWith('Timer')?undefined:v instanceof Set?[...v]:v);
    const target=file(code);
    try{
      fs.writeFileSync(target+'.tmp',data,{mode:0o600,flush:true});
      fs.renameSync(target+'.tmp',target);
    }catch(e){
      drop(code);
      console.error('Room checkpoint unavailable:',e.code);
    }
  }
  function load(){
    const result=[];
    for(const name of fs.readdirSync(dir)){
      if(!/^[A-Z2-9]{6}\.json$/.test(name)) continue;
      const code=name.slice(0,6);
      const raw=fs.readFileSync(file(code),'utf8');
      try{
        const r=JSON.parse(raw);
        if(r.version!==1||r.code!==code||!r.started||r.roundEnded||
          !Number.isFinite(r.time)||Math.abs(Date.now()-r.time)>600000||
          !['draw','discard'].includes(r.phase)||r.players.length<2||
          !r.players.some(p=>p.seat===r.current)||!Array.isArray(r.deck)||
          !Array.isArray(r.discard)||Object.values(r.surrenderDebits).some(n=>!Number.isFinite(n)))
          throw Error('Invalid checkpoint');
        for(const p of [...r.players,...r.pending]){
          if(!p.tokenHash||!Array.isArray(p.hand)) throw Error('Invalid seat');
          p.id='offline-'+crypto.randomUUID();
          p.disconnected=true;
        }
        for(const field of ['drawnSeats','surrendered','readyVotes']) r[field]=new Set(r[field]);
        result.push(r);
      }catch{
        console.warn('Skipping expired or invalid room checkpoint');
        drop(code);
      }
    }
    return result;
  }
  return {save,load,drop};
}
function matches(p,token){
  return typeof token==='string'&&!!token&&(p.token?p.token===token:p.tokenHash===hash(token));
}
module.exports={roomStore,matches};
