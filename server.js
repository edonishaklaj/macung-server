const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const crypto = require("crypto");
const { isKent, isMacung } = require("./handCheck");
const { verifyUser, verifyAccount, applyChips, debitChips, recordOnlineRound, recordGameHistory, settleRoundOnce, ATOMIC, HISTORY } = require("./chips");
const { buildGameRecord } = require("./gameHistory");
const { newRoomUid, opId, beginSettlement } = require("./roundPay");
const { makeCode, normalizeCode, JoinLimiter, clientAddress } = require("./roomCode");
const { cleanInput, EventLimiter } = require("./input");
const { createShutdown } = require("./shutdown");

const { isAllowedOrigin } = require("./origins");
const { report, roomRef, userRef, shortStack } = require("./monitor");
const { checkRoom, watchRooms } = require("./gameCheck");
const { ClientReports } = require("./clientReports");
const { Presence, onlineAccounts } = require("./presence");
const { attachFriends } = require("./friendPresence");
const { attachInvites, attachFriendPush } = require("./friendInvite");
const { friendIds, readBalance } = require("./chips");
const { attachPlayerSafety, attachPublicProfile, blockPeers, rpc: serverRpc } = require("./playerSafety");
const { createPush, createOneSignal, pushAllowed } = require("./pushNotify");
const { createAdminRouter } = require("./admin");
const { createMonitoring } = require("./adminMonitoring");
const { createSuspensions, suspendedAnswer } = require("./suspensions");
const { createStatistics } = require("./adminStatistics");

const app = express();
// B9: only macung.com (and the other game sites) may connect from a browser
const corsOrigin = (origin, cb) => cb(null, isAllowedOrigin(origin));
app.use(cors({ origin: corsOrigin }));
// Pika 97: private administration, every route checked by requireAdmin (admin.js)
// Pika 99: accounts, suspensions and reports (adminModeration.js)
// Pika 100: statistics, read-only (adminStatistics.js)
app.use("/api/admin", createAdminRouter({ verifyAccount, report, userRef, monitoring: () => monitoring(), statistics: createStatistics({ report }),
  moderation: { onlineIds: () => onlineAccounts(presence,rooms), onSuspended: id => suspendSeats(id).catch(e=>report("ERROR","admin.suspension","seat not freed: "+(e&&e.message),{})) } }));
app.use(express.json());
// Pika 09: error reports from the game in the browser → server log ([MONITOR])
const clientReports=new ClientReports({report,isAllowedOrigin});
app.post("/client-errors",express.text({type:"*/*",limit:"16kb"}),(req,res)=>clientReports.handle(req,res));
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: corsOrigin, methods: ["GET","POST"] },
  // B4: game messages are small; refuse anything bigger than 64 KB
  maxHttpBufferSize: 64*1024,
  // The CORS check above covers polling; WebSockets skip CORS, so the
  // origin is checked again for every new connection
  allowRequest: (req, cb) => {
    const ok = isAllowedOrigin(req.headers.origin);
    if (!ok) console.log("Refused origin:", req.headers.origin);
    cb(null, ok);
  },
});

// B3: the old /send-welcome endpoint was removed: it let anyone send email
// (with their own HTML) from the game's Gmail account to any address.

// ── ONESIGNAL PUSH (optional) ────────────────────────────────────────────────
// Env vars në Render: ONESIGNAL_APP_ID + ONESIGNAL_REST_API_KEY
// B10: sent to account ids checked by the server (userId), never to an email
// the browser sends: the game logs in to OneSignal with the account id.
// Pika 49: `from` = the account the message is about; players in a block with
// it get nothing (and nothing is sent if the blocks can't be checked).
// The OneSignal answer is checked (pushNotify.createOneSignal): a push
// counts as sent only when OneSignal accepted it for a recipient.
const oneSignal=createOneSignal({
  appId:process.env.ONESIGNAL_APP_ID, apiKey:process.env.ONESIGNAL_REST_API_KEY,
  blockPeers, report:(...a)=>report(...a),
});
// The accounts' own «Të gjitha njoftimet» is read first (pushAllowed): switched
// off on one device it counts for every device that is still subscribed.
async function sendPush(userIds, title, message, fetchFn=fetch, from=null, url="https://www.macung.com"){
  if(!oneSignal.enabled()) return {ok:false,reason:"config"};
  const ids=await pushAllowed(userIds,{fetchFn,report:(...a)=>report(...a)});
  if(!ids) return {ok:false,reason:"prefs_check"};
  return createOneSignal({appId:process.env.ONESIGNAL_APP_ID, apiKey:process.env.ONESIGNAL_REST_API_KEY,
    fetchFn, blockPeers, report:(...a)=>report(...a)}).send(ids,title,message,from,url);
}

// Pika 92: friend events, rewards and the daily bonus (see pushNotify.js)
const push=createPush({
  rpc:(name,body)=>serverRpc(name,body,fetch),
  send:(ids,title,message,from,url)=>oneSignal.send(ids,title,message,from,url),
  enabled:oneSignal.enabled,
});
const dailyPush=setInterval(()=>push.dailyTick().catch(()=>{}),15*60000);
if(dailyPush.unref) dailyPush.unref();

const rooms = {};

// B8: too many wrong room codes from one address → wait a while
const joinLimiter=new JoinLimiter();
const MAX_WRONG_CODES_PER_SOCKET=5;
// Emoji players may send at an online table (the client offers the same list).
const REACTION_EMOJIS=["😂","😍","😡","😢","😎","👏","🔥","🤣","😮","👍","❤️","🤦"];
const REACTION_COOLDOWN_MS=2000;
setInterval(()=>joinLimiter.sweep(),10*60*1000).unref();

// B5: one account = one seat per room (two tabs would show two hands and
// let one person play against the others twice)
function hasAccount(r, userId){
  return !!userId&&[...r.players,...r.pending].some(p=>p.userId===userId);
}

function getRoomBySocket(sid){
  return Object.values(rooms).find(r=>
    r.players.some(p=>p.id===sid)||r.pending.some(p=>p.id===sid)
  );
}

const SUITS=["♠","♥","♦","♣"];
const VALUES=["A","2","3","4","5","6","7","8","9","10","J","Q","K"];

function createDeck(){
  const d=[];
  for(let c=0;c<2;c++){
    for(const s of SUITS) for(const v of VALUES)
      d.push({id:`${v}${s}_${c}`,value:v,suit:s,isJoker:false});
    d.push({id:`JK_${c}`,value:"★",suit:"★",isJoker:true});
  }
  return shuffle(d);
}

function shuffle(a){
  const b=[...a];
  for(let i=b.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [b[i],b[j]]=[b[j],b[i]];
  }
  return b;
}

// Pika 07: playerDiscards is only the picture of the discard pile (who threw
// what). A card shown there must still be on the pile: once it is taken by a
// player or shuffled back into the deck it is no longer shown (the game
// against the computer does the same).
function syncShownDiscards(r){
  const onPile=new Set(r.discard.map(c=>c.id));
  for(const s of Object.keys(r.playerDiscards)) r.playerDiscards[s]=r.playerDiscards[s].filter(c=>onPile.has(c.id));
}
// The deck is empty: the discard pile except its top card becomes the new
// shuffled deck. Returns false if there is nothing to shuffle.
function refillDeck(r){
  if(r.deck.length>0) return true;
  if(r.discard.length<=1) return false;
  const top=r.discard.pop();r.deck=shuffle(r.discard);r.discard=[top];
  syncShownDiscards(r);
  return true;
}

// Clockwise next seat: 0→3→2→1→0
function nextSeat(cur, activeSet){
  for(let i=1;i<=4;i++){
    const s=(cur+4-i)%4;
    if(activeSet.has(s)) return s;
  }
  return cur;
}

const TABLES=[
  {id:1,surrender:50,kent:100,macung:200},     // €0.50 / €1 / €2
  {id:2,surrender:100,kent:200,macung:400},    // €1 / €2 / €4
  {id:3,surrender:200,kent:500,macung:1000},   // €2 / €5 / €10
  {id:4,surrender:500,kent:1000,macung:2000},  // €5 / €10 / €20
  {id:5,surrender:1000,kent:2000,macung:4000}, // €10 / €20 / €40
];

function newRoom(tableId){
  return {
    uid:newRoomUid(),
    tableId,
    players:[],
    pending:[],
    deck:[],discard:[],
    playerDiscards:{0:[],1:[],2:[],3:[]},
    current:0,dealer:0,
    host:0,                 // seat that starts the game (the creator; passes on if they leave before the start)
    phase:"waiting",hasDrawn:false,
    roundNum:1,
    scores:{0:0,1:0,2:0,3:0},
    started:false,
    surrendered:new Set(),  // seats out of the current round (dorëzim)
    drawnSeats:new Set(),   // seats that already drew this round (no surrender after that)
    surrenderFees:{},
    surrenderPot:0,         // fees paid this round, go to the round winner
    surrenderDebits:{},     // seat → promise of the fee really taken from the account
    surrenderUsers:{},      // seat → account of who surrendered (stats if they leave)
    surrenderNames:{},      // seat → name of who surrendered (history if they leave)
    surrenderPlayers:{},    // seat → the player (the fee goes back if the round is cancelled)
  };
}

// Next dealer: the seat that plays right after the current dealer (same
// direction as the turns, 0→3→2→1), among next round's players (current +
// pending), skipping empty seats. Doesn't depend on who won the round.
function nextDealerSeat(r){
  const seats=new Set([...r.players,...r.pending].map(p=>p.seat));
  let d=(r.dealer+3)%4;
  for(let i=0;i<4&&!seats.has(d);i++) d=(d+3)%4;
  return d;
}
function nextDealerInfo(r){
  const seat=nextDealerSeat(r);
  const p=[...r.players,...r.pending].find(x=>x.seat===seat);
  return {nextDealer:seat,nextDealerName:p?p.name:""};
}

// The player's cards in the order shown on their screen (localHand), using the
// server's own cards. For Kent the game sets the free card aside before sending,
// so cards missing from localHand go at the end. null = a card they don't hold.
function orderedHand(p, localHand){
  const byId=new Map(p.hand.map(c=>[c.id,c]));
  const seen=new Set(), out=[];
  for(const c of Array.isArray(localHand)?localHand:[]){
    const card=c&&byId.get(c.id);
    if(!card||seen.has(card.id)) return null;
    seen.add(card.id); out.push(card);
  }
  p.hand.forEach(c=>{ if(!seen.has(c.id)) out.push(c); });
  return out;
}

// Every connected player voted for the next round
function allReady(r){
  const online=r.players.filter(p=>!p.disconnected);
  return online.length>0&&online.every(p=>r.readyVotes&&r.readyVotes.has(p.seat));
}

// Seats still playing the current round
function activeSeats(r){
  return new Set(r.players.map(p=>p.seat).filter(s=>!r.surrendered.has(s)));
}

function roomInfo(code){
  const r=rooms[code];
  return {
    code,
    tableId:r.tableId,
    started:r.started,
    host:r.host,
    players:r.players.map(p=>({seat:p.seat,name:p.name,cardCount:p.hand.length})),
    pending:r.pending.map(p=>({seat:p.seat,name:p.name})),
  };
}

function gameState(r){
  return {
    reactions:true,
    quickMessages:true,
    code:r.code,
    tableId:r.tableId,
    current:r.current,
    dealer:r.dealer,
    phase:r.phase,
    hasDrawn:r.hasDrawn,
    roundNum:r.roundNum,
    scores:r.scores,
    discard:r.discard,
    playerDiscards:r.playerDiscards,
    deckCount:r.deck.length,
    players:r.players.map(p=>({seat:p.seat,name:p.name,cardCount:p.hand.length})),
    playerCount:r.players.length,
    surrendered:[...r.surrendered],
    drawnSeats:[...r.drawnSeats],
    deal:dealInfo(r),
  };
}

// Shpërndarja online: the cards are dealt at once here, the pages show them
// arriving one by one. For that short, shared time the first turn waits
// (scheduleAutoMove) — the same for every player, whatever their animation speed.
// The deal itself (cards, order, turn) doesn't change. 0 turns it off.
const DEAL_STEP_MS=Number.isFinite(Number(process.env.DEAL_STEP_MS))&&process.env.DEAL_STEP_MS!==""?Number(process.env.DEAL_STEP_MS):120;
const DEAL_TAIL_MS=Number.isFinite(Number(process.env.DEAL_TAIL_MS))&&process.env.DEAL_TAIL_MS!==""?Number(process.env.DEAL_TAIL_MS):600;
function dealIntroMs(playerCount){
  if(DEAL_STEP_MS<=0) return 0;
  return (playerCount*14+1)*DEAL_STEP_MS+DEAL_TAIL_MS;
}
// Time left of the deal's shared interval; 0 once anybody moved after the deal
// (an older page may discard at once) or once the time is over.
function dealIntroLeft(r,t=Date.now()){
  if(!r.dealAt||!r.dealIntroMs||r.roundEnded) return 0;
  if(r.phase!=="discard"||r.current!==r.dealer||r.discard.length>0) return 0;
  return Math.max(0,r.dealAt+r.dealIntroMs-t);
}
// What the pages need for the animation: which deal (a new one, or the same one
// again after a refresh), how long the shared time is and how much of it passed.
function dealInfo(r){
  const t=Date.now();
  const left=dealIntroLeft(r,t);
  if(left<=0) return null;
  return {n:r.dealId,introMs:r.dealIntroMs,elapsedMs:r.dealIntroMs-left};
}

function broadcast(code){
  const r=rooms[code];
  io.to(code).emit("gameUpdate",gameState(r));
  r.players.forEach(p=>io.to(p.id).emit("yourHand",{hand:p.hand}));
  scheduleAutoMove(r);
  // Pika 09: only checks and reports, changes nothing
  r.lastMoveAt=Date.now();
  checkRoom(r,"broadcast");
}

// A4: how long a dropped player keeps the seat mid-round, and how long the
// table waits for them when it is their turn (same 30s as the client timer).
const RECONNECT_GRACE_MS=Number(process.env.RECONNECT_GRACE_MS)||60000;
const OFFLINE_TURN_MS=Number(process.env.OFFLINE_TURN_MS)||30000;
// A13: a connected player's own client moves at 30s; if it doesn't (frozen tab,
// modified client), the server makes that same move a little later.
const TURN_TIMEOUT_MS=Number(process.env.TURN_TIMEOUT_MS)||40000;

// If the player whose turn it is doesn't move in time, the server makes the
// same move the client's own 30s timer would: draw from the deck, then throw
// a card back (the one just drawn, never a Joker). Nothing about the rules
// changes; it only keeps the table from waiting forever.
// Lost connection: after OFFLINE_TURN_MS. Still connected but silent (A13):
// after TURN_TIMEOUT_MS, a bit longer than the client's own timer.
// Runs again after every move (broadcast), so each phase gets its own time.
function scheduleAutoMove(r){
  if(r.autoMoveTimer){ clearTimeout(r.autoMoveTimer); r.autoMoveTimer=null; }
  // Fewer than 2 players: the game is over ("gameEnded"), nothing to move
  if(!r.started||r.roundEnded||r.players.length<2) return;
  const p=r.players.find(x=>x.seat===r.current);
  if(!p||r.surrendered.has(p.seat)) return;
  const turn=r.turnSeq=(r.turnSeq||0)+1;
  // the first turn of a round starts once the deal has been shown (dealInfo)
  const intro=dealIntroLeft(r);
  r.autoMoveTimer=setTimeout(()=>{
    r.autoMoveTimer=null;
    if(rooms[r.code]!==r||!r.started||r.roundEnded||r.players.length<2||r.turnSeq!==turn) return;
    if(r.current!==p.seat||!r.players.includes(p)) return;
    autoMove(r,p);
  },intro+(p.disconnected?OFFLINE_TURN_MS:TURN_TIMEOUT_MS));
}

function autoMove(r,p){
  let drawn=null;
  if(r.phase==="draw"&&!r.hasDrawn){
    if(refillDeck(r)){
      drawn=r.deck.shift();
      p.hand.push(drawn);
      r.hasDrawn=true;r.phase="discard";
      r.drawnSeats.add(p.seat);
    }
  }
  if(r.phase==="discard"){
    let idx=drawn&&!drawn.isJoker?p.hand.indexOf(drawn):-1;
    if(idx<0) for(let i=p.hand.length-1;i>=0;i--) if(!p.hand[i].isJoker){ idx=i; break; }
    if(idx>=0){
      const card=p.hand.splice(idx,1)[0];
      r.discard.push(card);
      r.playerDiscards[p.seat].push(card);
    }
  }
  console.log(p.disconnected?"Auto move for offline player:":"Auto move after turn timeout:",roomRef(r.code),"seat",p.seat);
  r.current=nextSeat(r.current,activeSeats(r));
  r.phase="draw";r.hasDrawn=false;
  broadcast(r.code);
}

function dealRound(code){
  if(shutdown.active) return; // the server is closing: no new round
  const r=rooms[code];
  r.started=true;
  r.deck=createDeck();
  r.discard=[];
  r.playerDiscards={0:[],1:[],2:[],3:[]};
  r.hasDrawn=true;
  r.roundEnded=false;
  r.surrendered=new Set();
  r.drawnSeats=new Set();
  r.surrenderFees={};
  r.surrenderPot=0;
  r.surrenderDebits={};
  r.surrenderUsers={};
  r.surrenderNames={};
  r.surrenderPlayers={};
  r.leavers=[];   // B6: left this round without surrendering → still pay at the end
  r.players.forEach(p=>{p.hand=[];});

  const ds=r.dealer;
  [...r.players].sort((a,b)=>a.seat-b.seat).forEach(p=>{
    const n=p.seat===ds?15:14;
    for(let i=0;i<n;i++) p.hand.push(r.deck.shift());
  });

  // Dealer starts with 15 cards and must discard first
  r.phase="discard";
  r.current=ds;
  r.dealId=crypto.randomUUID();
  r.dealAt=Date.now();
  r.dealIntroMs=dealIntroMs(r.players.length);

  broadcast(code);
}

// Pays the round: every active loser pays val, surrendered players already paid
// their fee (surrenderPot). The winner collects both. Returns {seat: +/-chips}.
// leaverVal: what a player who left mid-round pays (default: the same val).
// info (Pika 53, history only): {type:"macung"|"kent", winnerHand} — nothing
// here depends on it; without it the round was won because the others
// surrendered or left.
function settleRound(r, winnerSeat, val, leaverVal=val, info={}){
  // Korrigjimi 01: a round is paid, counted and recorded once. A second call
  // is reported and stops here (returns null: the caller sends no result).
  // Closing: a round that isn't being paid yet stays unpaid (nothing is taken)
  if(shutdown.active) return null;
  if(!beginSettlement(r,()=>report("CRITICAL","chips.double","round settled twice — second one stopped",{room:roomRef(r.code),round:r.roundNum,seat:winnerSeat}))) return null;
  const payments={};
  let gain=r.surrenderPot;
  // B6: players who left in the middle of this round lose like everyone else
  // (Kent value if someone closes with Kent, Maçung value for Maçung)
  const leavers=(r.leavers||[]).filter(x=>x.seat!==winnerSeat&&!r.players.some(p=>p.seat===x.seat));
  r.players.forEach(x=>{
    if(x.seat===winnerSeat) return;
    if(r.surrendered.has(x.seat)){ payments[x.seat]=-(r.surrenderFees[x.seat]||0); return; }
    r.scores[x.seat]+=val;
    payments[x.seat]=-val;
    gain+=val;
  });
  leavers.forEach(x=>{ r.scores[x.seat]+=leaverVal; payments[x.seat]=-leaverVal; gain+=leaverVal; });
  r.scores[winnerSeat]-=gain;
  payments[winnerSeat]=gain;
  // Save to the accounts. Losers are charged first; the winner then gets only
  // what was really taken from accounts (guests and empty balances pay 0), so
  // no chips are created from nothing. Surrendered players were charged when
  // they surrendered.
  const loserSeats=[];   // paid = the surrender fee, taken when they surrendered
  const winner=r.players.find(x=>x.seat===winnerSeat);
  r.players.forEach(x=>{
    if(x.seat===winnerSeat) return;
    loserSeats.push({seat:x.seat,account:!!x.userId,userId:x.userId,name:x.name,...(r.surrendered.has(x.seat)
      ?{outcome:"surrender",amount:r.surrenderFees[x.seat]||0,paid:r.surrenderDebits[x.seat]||Promise.resolve({status:"skipped",debited:0})}
      :{outcome:"loss",amount:val,player:x,op:opId(r,r.roundNum,"l",x.seat)})});
  });
  leavers.forEach(x=>{
    loserSeats.push({seat:x.seat,account:!!x.userId,userId:x.userId,name:x.name,outcome:"left",amount:leaverVal,player:x,op:opId(r,r.roundNum,"x",x.seat)});
  });
  // A36: a player who surrendered and then left the room already paid the fee;
  // it still goes to the winner (it is part of surrenderPot above)
  Object.keys(r.surrenderDebits||{}).map(Number).forEach(seat=>{
    if(seat===winnerSeat||!r.surrendered.has(seat)||r.players.some(p=>p.seat===seat)) return;
    // Pika 06: their loss is still saved in their stats (once); the seat is
    // left out of the amounts on screen (someone else may sit there now)
    loserSeats.push({seat,account:false,userId:r.surrenderUsers?.[seat]||null,name:r.surrenderNames?.[seat],outcome:"surrender",amount:r.surrenderFees[seat]||0,paid:r.surrenderDebits[seat]});
  });
  r.leavers=[];
  const code=r.code, roundNum=r.roundNum;
  // Pika 53: what the history needs, taken now (players may leave before the money is confirmed)
  const table=TABLES.find(t=>t.id===r.tableId)||TABLES[0];
  const hist={gameId:`${r.uid}-${roundNum}`,tableId:table.id,fees:{surrender:table.surrender,kent:table.kent,macung:table.macung},
    startedAt:r.dealAt||null,endedAt:Date.now(),winType:info.type||"surrender",winnerSeat,winnerHand:info.winnerHand||[],
    winnerName:winner?.name,winnerUser:winner?.userId||null};
  // each loser's charge: starts now, or is the surrender fee from before
  const takeAll=()=>Promise.all(loserSeats.map(x=>x.paid||chargeAccount(x.player,x.amount,x.op)));
  // Pika 53: the round for the history, with the amounts that really moved
  const historyOf=(won,amounts)=>buildGameRecord({...hist,participants:[
    {seat:winnerSeat,name:hist.winnerName,userId:hist.winnerUser,outcome:"win",delta:won},
    ...loserSeats.map((x,i)=>({seat:x.seat,name:x.name,userId:x.userId,outcome:x.outcome,delta:0-amounts[i]||0})),
  ]});
  // The result screen first shows the table amounts (payments); this sends
  // what really moved: the winner's real gain and each account loser's real
  // loss. Guests' amounts are only on their screen, so they're left out.
  const confirmed=(won,amounts)=>{
    const real={[winnerSeat]:won};
    loserSeats.forEach((x,i)=>{ if(x.account) real[x.seat]=-amounts[i]; });
    // Only guests at the table → no account money moved; the table amounts stay
    if(!winner?.userId&&!loserSeats.some(x=>x.account)) return;
    // Korrigjimi 01: kept so a player who comes back after the round (and
    // missed this event) gets the confirmed amounts too
    r.lastSettled={roundNum,payments:real};
    io.to(code).emit("paymentsSettled",r.lastSettled);
  };
  // CHIPS_ATOMIC=1: the whole round in one database transaction (chips.js).
  // → false: the database doesn't have it yet, nothing was saved: pay step by step
  const settleAtOnce=async()=>{
    // a surrender fee still being saved is waited for; whatever its answer was,
    // the database reads what it really saved (or takes it now, once)
    await Promise.all(loserSeats.map(x=>x.paid));
    if(!hist.winnerUser&&!loserSeats.some(x=>x.userId)) return true; // only guests: nothing to save
    const all=[{seat:winnerSeat,userId:hist.winnerUser,outcome:"win",amount:0},...loserSeats];
    const res=await settleRoundOnce(hist.gameId,all.map(x=>({seat:x.seat,user_id:x.userId||null,outcome:x.outcome,amount:x.amount})),
      historyOf(0,loserSeats.map(()=>0)));
    const where={op:hist.gameId,room:roomRef(code),round:roundNum,kind:"round",result:res.status};
    if(res.status==="missing"){ report("CRITICAL","chips.config","CHIPS_ATOMIC=1 but settle_online_round is not in the database — round paid step by step",where); return false; }
    if(res.status==="skipped") return true; // no database configured (local development)
    if(res.status==="unknown") report("CRITICAL","chips.unknown","UNKNOWN: the round may or may not be saved (all of it or nothing) — check online_round_settlements before any fix",where);
    if(res.status==="failed") report("CRITICAL","chips.unpaid","UNPAID: the round surely was not saved — nobody was charged, only surrender fees were taken before",where);
    if(res.status!=="ok") return true;
    const [w,...losers]=res.players;
    [winner,...loserSeats.map(x=>x.player)].forEach((p,i)=>{
      const balance=res.players[i].balance;
      if(!p||!Number.isInteger(balance)) return;
      if(balance<0) report("CRITICAL","chips.negative","negative chips balance",{user:userRef(p.userId),balance});
      sendBalance(p,balance);
    });
    confirmed(w.delta,losers.map(x=>-x.delta));
    if(HISTORY&&hist.winnerUser) push.rewards([hist.winnerUser]);
    return true;
  };
  const steps=ATOMIC?settleAtOnce().then(done=>done?null:takeAll()):takeAll();
  // Pika 48: a rematch reads the balances only after this round is paid
  r.settling=shutdown.track(steps.then(async results=>{
    if(!results) return; // saved in one transaction
    // Korrigjimi 01: only confirmed amounts count. A loser's charge that failed
    // (surely not taken) or is unknown (may be taken) is reported for a check;
    // the winner gets only what was surely taken.
    results.forEach((x,i)=>{
      const who=loserSeats[i];
      if(x.status==="unknown") report("CRITICAL","chips.unknown","UNKNOWN: loser's charge may or may not be saved — check the database before any fix",{user:userRef(who.userId),requested:x.requested,op:x.op,room:roomRef(code),round:roundNum,kind:"debit"});
      else if(x.status==="failed") report("ERROR","chips.not_charged","loser was not charged (database refused) — nothing moved",{user:userRef(who.userId),requested:x.requested,op:x.op,room:roomRef(code),round:roundNum});
    });
    const amounts=results.map(x=>x.status==="ok"?x.debited:0);
    const due=amounts.reduce((a,b)=>a+b,0);
    const winOp=opId(r,roundNum,"w",winnerSeat);
    // Pika 06: what the winner's account really got. Korrigjimi 01: "failed"
    // (surely not paid → UNPAID, safe to fix once by hand) is kept apart from
    // "unknown" (may already be paid → UNKNOWN, check the op first).
    const pay=await payAccount(winner, due, winOp);
    const won=pay==="ok"||pay==="skipped"?due:0;
    if(pay==="failed") report("CRITICAL","chips.unpaid","UNPAID: winner surely did not get the chips (fix by hand once)",{user:userRef(winner.userId),due,op:winOp,room:roomRef(code),round:roundNum,result:"failed"});
    if(pay==="unknown") report("CRITICAL","chips.unknown","UNKNOWN: winner's payment may or may not be saved — check the database before any fix",{user:userRef(winner.userId),due,op:winOp,room:roomRef(code),round:roundNum,kind:"credit"});
    // B7: stats are saved here, never by the browser
    const stat=(userId,isWin,amount,seat)=>{
      const op=opId(r,roundNum,"t",seat);
      return shutdown.track(recordOnlineRound(userId,isWin,amount,undefined,op).then(st=>{
        if(st!=="ok") report("ERROR","stats.save","round stats not confirmed",{user:userRef(userId),round:roundNum,room:roomRef(code),result:st,op});
      }),{kind:"stats",user:userRef(userId),room:roomRef(code),round:roundNum,op});
    };
    if(winner?.userId) stat(winner.userId, true, won, winnerSeat);
    loserSeats.forEach((x,i)=>{ if(x.userId) stat(x.userId, false, amounts[i], x.seat); });
    // Pika 53: the same confirmed amounts go to each player's history (once per round)
    const record=historyOf(won,amounts);
    // Pika 92: a reached goal → «Një shpërblim i ri po të pret» (once per goal)
    if(record) shutdown.track(recordGameHistory(record),{kind:"history",room:roomRef(code),round:roundNum}).then(st=>{ if(st==="ok"&&hist.winnerUser) push.rewards([hist.winnerUser]); });
    confirmed(won,amounts);
  }).catch(e=>report("CRITICAL","round.settle","round payment failed: "+(e&&e.message),{room:roomRef(code),round:roundNum,stack:shortStack(e)})),{kind:"round",op:hist.gameId,room:roomRef(code),round:roundNum});
  r.roundEnded=true;
  r.phase="ended";
  return payments;
}

// Takes up to `amount` from a player's account and sends them the new balance.
// Resolves to {status, debited, requested, op}: debited is what was surely
// taken (0 for guests, on failure and when unknown).
function chargeAccount(p, amount, op){
  if(!p||!p.userId||!(amount>0)) return Promise.resolve({status:"skipped",debited:0,requested:amount,op});
  return shutdown.track(debitChips(p.userId, amount, undefined, op).then(({status,debited,balance})=>{
    if(balance!==null&&balance<0) report("CRITICAL","chips.negative","negative chips balance",{user:userRef(p.userId),balance});
    if(balance!==null) sendBalance(p, balance);
    return {status,debited,requested:amount,op};
  }),{kind:"debit",user:userRef(p.userId),requested:amount,op});
}

// Saves a player's chips change to their account (guests: nothing saved)
// and sends them the new balance. Resolves to "ok" | "skipped" (guest or
// nothing to pay) | "failed" (surely not saved) | "unknown" (may be saved).
function payAccount(p, delta, op){
  if(!p||!p.userId||!delta) return Promise.resolve("skipped");
  return shutdown.track(applyChips(p.userId, delta, undefined, op).then(({status,balance})=>{
    if(status!=="ok") return status;
    if(balance<0) report("CRITICAL","chips.negative","negative chips balance",{user:userRef(p.userId),balance});
    sendBalance(p, balance);
    return "ok";
  }),{kind:"credit",user:userRef(p.userId),due:delta,op});
}

// Korrigjimi 01: the last confirmed balance is kept on the player, so it can
// be sent again when they come back (they may have missed it while offline)
function sendBalance(p, balance){
  p.balance=balance;
  io.to(p.id).emit("balanceUpdate",{balance});
}

// What a player who leaves mid-round pays when nobody closes with Kent or
// Maçung (the others surrendered or left): the table's Kent value, so leaving
// never costs less than losing the round.
function leaverFee(r){
  return (TABLES.find(t=>t.id===r.tableId)||TABLES[0]).kent;
}

// Everyone else surrendered or left → the last player wins the round and takes
// the fees (and what the leavers pay)
function endRoundBySurrender(code, winnerSeat){
  const r=rooms[code];
  const w=r.players.find(x=>x.seat===winnerSeat);
  const payments=settleRound(r, winnerSeat, 0, leaverFee(r));
  if(!payments) return; // Korrigjimi 01: this round was already settled
  r.current=winnerSeat;
  broadcast(code);
  // Pika 03: kept so a player who was offline at the round end gets it on return
  r.lastResult={
    type:"surrender",winner:winnerSeat,val:0,
    winnerName:w?w.name:"",
    winnerHand:[],
    scores:r.scores,
    playerCount:r.players.length,
    payments,
    surrendered:[...r.surrendered],
    ...nextDealerInfo(r),
    roundNum:r.roundNum,
  };
  io.to(code).emit("gameFinished",r.lastResult);
  beginRematch(r);
}

// B2: one bad message must never stop the server for everyone. Every event
// gets a plain object as data (never undefined/null/string), a callback that
// is always a function, and its errors (sync or async) are logged, not thrown.
// B4: the data is also checked and trimmed (cleanInput), and a connection
// that sends too many messages has the extra ones dropped (limiter).
// Errors the page can tell apart (code): log in again vs. the check is down for now
const AUTH_REQUIRED={error:"Për të luajtur online, kyçu ose krijo një llogari.",code:"AUTH_REQUIRED"};
const AUTH_UNAVAILABLE={error:"Llogaria nuk mund të verifikohet tani. Provo përsëri pas pak.",code:"AUTH_UNAVAILABLE",retry:true};
// Pika 99: administrative suspensions (suspensions.js) stop new online play only
const suspensions=createSuspensions({report});
const SERVER_RESTART={error:"Serveri po rifillon. Provo përsëri pas pak.",code:"SERVER_RESTART",retry:true};
const SEAT_OTHER_ACCOUNT={error:"Ky vend i përket një llogarie tjetër.",code:"SEAT_OTHER_ACCOUNT"};

function safeHandler(event, fn, limiter, onFlood){
  return (...args)=>{
    const raw=args[0]&&typeof args[0]==="object"&&!Array.isArray(args[0])?args[0]:{};
    const cb=typeof args[args.length-1]==="function"?args[args.length-1]:()=>{};
    // Closing: no move, surrender, exit or lost connection changes a table any more
    if(shutdown.active){ cb(SERVER_RESTART); return; }
    if(limiter&&!limiter.take()){
      cb({error:"Shumë kërkesa. Prit pak."});
      if(onFlood) onFlood();
      return;
    }
    const data=cleanInput(raw);
    if("tableId" in raw&&data.tableId===null){ cb({error:"Tavolinë e panjohur"}); return; }
    try{
      const res=fn(data,cb);
      if(res&&typeof res.catch==="function") res.catch(e=>handlerError(event,e,data));
    }catch(e){
      handlerError(event,e,data);
    }
  };
}

// Pika 09: an error inside a game event, reported with the part of the game it hit
const EVENT_CAT={createRoom:"room.create",findRoom:"room.create",joinRoom:"room.join",rejoinRoom:"reconnect",
  startGame:"round.deal",newRound:"round.start",rematchAccept:"round.start",drawDeck:"game.move",drawDiscard:"game.move",discardCard:"game.move",
  surrender:"game.move",finishGame:"round.end",leaveRoom:"room.leave",disconnect:"room.leave"};
function handlerError(event,e,data){
  const r=data&&typeof data.code==="string"?rooms[data.code]:null;
  report("ERROR",EVENT_CAT[event]||"socket.handler",`error in "${event}": ${e&&e.message}`,
    {event,stack:shortStack(e),room:r?roomRef(r.code):undefined,phase:r?.phase,players:r?.players.length});
}

// Pika 03: a room is deleted only when nobody in it is online and every kept
// seat's own reconnect time (RECONNECT_GRACE_MS from when that player dropped)
// is over. Several players may be away at once; each keeps their own time.
const anyOnline=r=>[...r.players,...r.pending].some(p=>!p.disconnected);
function deleteRoom(r){
  if(r.readyTimer){ clearTimeout(r.readyTimer); r.readyTimer=null; }
  if(r.autoMoveTimer){ clearTimeout(r.autoMoveTimer); r.autoMoveTimer=null; }
  if(r.abandonTimer){ clearTimeout(r.abandonTimer); r.abandonTimer=null; }
  [...r.players,...r.pending].forEach(p=>{ if(p.graceTimer){ clearTimeout(p.graceTimer); p.graceTimer=null; } });
  if(rooms[r.code]===r) delete rooms[r.code];
  console.log(`Room deleted: ${roomRef(r.code)}`);
}
function checkAbandoned(r){
  if(r.abandonTimer){ clearTimeout(r.abandonTimer); r.abandonTimer=null; }
  if(rooms[r.code]!==r||anyOnline(r)) return;
  const all=[...r.players,...r.pending];
  if(all.length===0){ deleteRoom(r); return; }
  const until=Math.max(...all.map(p=>(p.offlineAt||0)+RECONNECT_GRACE_MS));
  r.abandonTimer=setTimeout(()=>{
    r.abandonTimer=null;
    if(rooms[r.code]!==r||anyOnline(r)) return;
    const left=Math.max(...[...r.players,...r.pending].map(p=>(p.offlineAt||0)+RECONNECT_GRACE_MS))-Date.now();
    if(left>0) checkAbandoned(r); else deleteRoom(r);
  },Math.max(0,until-Date.now()));
}

// What happens to the round after a player left for good: the same rules as
// before (A35, B6, A36, last player in the round, turn passed on). Pika 03: run
// when someone is online to play on; if nobody is, it waits until the first
// player comes back (rejoinRoom), so no winner is named while everyone is away.
function afterLeave(r,leaverName){
  if(!r.started) return;
  if(!anyOnline(r)){ r.afterLeaveName=leaverName; return; }
  r.afterLeaveName=null;
  if(r.players.length===1&&r.pending.length>0){
    if(!r.roundEnded) endRoundBySurrender(r.code, r.players[0].seat);
  } else if(r.players.length<2&&r.roundEnded&&r.readyTimer){
    // Pika 48: between games the rematch handles it (alone → wait or lobby)
    maybeStartRematch(r);
  } else if(r.players.length<2){
    // Only 1 player remains → game can't continue. B6: if the round was
    // still running, the one who stays wins it and the leavers pay.
    // A36: also when only surrender fees are on the table, so they aren't lost
    if(!r.roundEnded&&r.players.length===1&&((r.leavers||[]).length>0||r.surrenderPot>0)){
      settleRound(r, r.players[0].seat, 0, leaverFee(r));
    }
    io.to(r.code).emit("gameEnded",{message:`❌ ${leaverName} doli — loja mbaroi`});
  } else if(!r.roundEnded&&activeSeats(r).size===1){
    // Everyone still in the round left or surrendered → last player wins it
    endRoundBySurrender(r.code,[...activeSeats(r)][0]);
  } else if(!r.roundEnded&&!r.players.some(p=>p.seat===r.current)){
    // It was the leaver's turn → pass turn to next active player so game doesn't hang
    r.current=nextSeat(r.current,activeSeats(r));
    r.phase="draw"; r.hasDrawn=false;
    broadcast(r.code);
  }
}

// ── Pika 48: revanshi me të njëjtët lojtarë ────────────────────────────────
// After every game the same room offers a rematch: same code, table and fees.
// The server keeps the 30 s countdown and every player's answer, and sends
// them to all pages (rematchUpdate). Everyone accepts → the next game starts
// at once. At the end of the time the players who accepted go on (at least 2);
// the others leave the table. Alone → wait for new players or go to the lobby.
// Only who has the chips for the table's highest loss (Maçung) may accept.
const REMATCH_MS=Number(process.env.REMATCH_MS)||30000;
const tableOf=r=>TABLES.find(t=>t.id===r.tableId)||TABLES[0];
const minChips=r=>tableOf(r).macung;
const rematchOpen=r=>!!(rooms[r.code]===r&&r.started&&r.roundEnded&&r.readyTimer);

// The room creator's role goes to the next player in turn order (0→3→2→1)
function passHost(r){
  const seats=new Set([...r.players,...r.pending].map(p=>p.seat));
  if(seats.has(r.host)||seats.size===0) return;
  let h=(r.host+3)%4;
  for(let i=0;i<4&&!seats.has(h);i++) h=(h+3)%4;
  r.host=h;
}

function rematchInfo(r){
  const here=new Set([...r.players,...r.pending].map(p=>p.seat));
  return {
    roundNum:r.roundNum,
    endsInMs:Math.max(0,(r.rematchEnds||0)-Date.now()),
    totalMs:REMATCH_MS,
    host:r.host,
    minChips:minChips(r),
    players:[
      ...r.players.map(p=>({seat:p.seat,name:p.name,status:r.readyVotes.has(p.seat)?"accepted":"waiting",offline:!!p.disconnected})),
      // joined during the game: they came to play the next one
      ...r.pending.map(p=>({seat:p.seat,name:p.name,status:"accepted",joined:true,offline:!!p.disconnected})),
      ...(r.rematchLeft||[]).filter(x=>!here.has(x.seat)).map(x=>({seat:x.seat,name:x.name,status:"left"})),
    ],
  };
}
function sendRematch(r){
  if(!rematchOpen(r)) return;
  io.to(r.code).emit("rematchUpdate",rematchInfo(r));
  // older pages: "X/Y gati"
  io.to(r.code).emit("readyUpdate",{ready:r.readyVotes.size,total:r.players.length});
}
function beginRematch(r){
  if(rooms[r.code]!==r||!r.roundEnded) return;
  if(r.readyTimer) clearTimeout(r.readyTimer);
  r.readyVotes=new Set();
  r.rematchLeft=[];
  r.rematchChecking=new Set();
  r.rematchStarting=false;
  r.rematchEnds=Date.now()+REMATCH_MS;
  const round=r.roundNum;
  r.readyTimer=setTimeout(()=>{ if(r.roundNum===round) rematchTimeout(r); },REMATCH_MS);
  sendRematch(r);
  maybeStartRematch(r);
}

// Enough chips for one more game: the table's Maçung value. Waits for the
// payments of the game that just ended, then reads the saved balance.
// Pika 5 (korrigjim, miratuar): only a balance read NOW decides. The balance
// kept in memory may be old (chips spent elsewhere after the last
// confirmation), so a failed read never starts a game: "CHIPS_UNAVAILABLE"
// and the player tries again.
async function enoughChips(r,p){
  const need=minChips(r);
  if(!p.userId) return {ok:false,reason:"NO_CHIPS",balance:0,need};
  try{ await Promise.race([r.settling,new Promise(res=>setTimeout(res,10000))]); }catch{ /* reported by settleRound */ }
  const read=await readBalance(p.userId);
  // "skipped" = no database configured (local development): nothing real to read
  const balance=read.status==="ok"?read.balance:read.status==="skipped"&&Number.isInteger(p.balance)?p.balance:null;
  if(!Number.isInteger(balance)) return {ok:false,reason:"CHIPS_UNAVAILABLE",need};
  return balance>=need?{ok:true,balance,need}:{ok:false,reason:"NO_CHIPS",balance,need};
}

// A player leaves the table between games (time over, or not enough chips).
// Their page gets "gameEnded" (old and new pages close the room with it).
function dropFromRematch(r,p,message,extra){
  r.players=r.players.filter(x=>x!==p);
  r.pending=r.pending.filter(x=>x!==p);
  if(p.graceTimer){ clearTimeout(p.graceTimer); p.graceTimer=null; }
  r.readyVotes.delete(p.seat);
  (r.rematchLeft||(r.rematchLeft=[])).push({seat:p.seat,name:p.name});
  io.to(p.id).emit("gameEnded",{message,rematch:true,...extra});
  io.sockets.sockets.get(p.id)?.leave(r.code);
  passHost(r);
  io.to(r.code).emit("playerLeft",{name:p.name});
  io.to(r.code).emit("roomUpdate",roomInfo(r.code));
  sendRematch(r);
}

// Everybody at the table accepted → start now. Nobody else here → alone.
function maybeStartRematch(r){
  if(!rematchOpen(r)||r.rematchStarting) return;
  const total=r.players.length+r.pending.length;
  if(total<=1){ goAlone(r); return; }
  if(r.players.every(p=>r.readyVotes.has(p.seat))) startRematch(r);
}
function rematchTimeout(r){
  if(!rematchOpen(r)) return;
  r.readyTimer=null;
  r.readyTimer=true; // still between games while the last steps run
  for(const p of [...r.players]){
    if(!r.readyVotes.has(p.seat)) dropFromRematch(r,p,"⏱ Koha mbaroi — nuk u bashkove në lojën e re");
  }
  r.readyTimer=null;
  if(rooms[r.code]!==r) return;
  const total=r.players.length+r.pending.length;
  if(total===0){ deleteRoom(r); return; }
  if(total===1){ goAlone(r); return; }
  r.readyTimer=true;
  startRematch(r);
}
async function startRematch(r){
  if(r.rematchStarting) return;
  r.rematchStarting=true;
  if(r.readyTimer&&r.readyTimer!==true) clearTimeout(r.readyTimer);
  r.readyTimer=true;
  // Pika 5 (korrigjim): right before the deal, EVERYBODY who would get cards
  // (r.players and r.pending) is checked again — a balance can fall after
  // the player accepted (chips spent elsewhere). Not enough or not verified
  // → no cards: that player leaves the table. Fewer than two left → no game.
  // r.rematchStarting stays true meanwhile, so a late accept or the timer
  // can't start (or pay) a second round; startNextRound runs once.
  const round=r.roundNum;
  // (also players away right now: one who comes back during the check is
  // still checked; startNextRound drops those still away)
  // Players may join (r.pending) while the database answers: the check runs
  // again for every newcomer until all participants are verified, and the
  // deal follows synchronously right after the last check (no await in
  // between), so nobody unverified gets cards. A table has at most 4 seats,
  // so this ends.
  const verified=new Set();
  for(;;){
    const seated=[...r.players,...r.pending].filter(q=>!verified.has(q));
    if(seated.length===0) break;
    const [checks,sus]=await Promise.all([Promise.all(seated.map(q=>
      enoughChips(r,q).catch(()=>({ok:false,reason:"CHIPS_UNAVAILABLE"})))),suspensions.read(seated.map(q=>q.userId))]);
    if(rooms[r.code]!==r||!r.roundEnded||r.roundNum!==round){ r.rematchStarting=false; return; }
    seated.forEach((q,i)=>{
      const c=checks[i];
      verified.add(q);
      if(!(r.players.includes(q)||r.pending.includes(q))) return;
      const a=sus.active.get(q.userId);
      if(a){ dropFromRematch(r,q,"⛔ "+suspendedAnswer(a).error,{suspended:{category:a.category,until:suspendedAnswer(a).until}}); return; }
      if(!sus.ok){ dropFromRematch(r,q,"⚠️ Llogaria nuk u verifikua — provo përsëri"); return; }
      if(c.ok) return;
      dropFromRematch(r,q,c.reason==="NO_CHIPS"?"❌ Nuk ke chips të mjaftueshme për këtë tavolinë":"⚠️ Bilanci nuk u verifikua — provo përsëri");
    });
  }
  r.rematchStarting=false;
  r.readyTimer=null;
  if(rooms[r.code]!==r||!r.roundEnded) return;
  const total=r.players.length+r.pending.length;
  if(total===0){ deleteRoom(r); return; }
  if(total===1){ goAlone(r); return; }
  startNextRound(r.code);
}

// Pika 99: the administrator suspended this account just now. A round that is
// running goes on untouched; a place that only waits for a round is freed now.
// (The checks before every deal stay: they do not depend on this.)
async function suspendSeats(userId){
  const {answer}=await suspensions.of(userId);
  if(!answer) return;
  for(const r of Object.values(rooms)){
    const p=[...r.players,...r.pending].find(x=>x.userId===userId);
    if(!p||(r.started&&!r.roundEnded&&!r.pending.includes(p))) continue;
    dropSuspended(r,p,answer);
    if(rooms[r.code]===r) maybeStartRematch(r);
  }
}
function dropSuspended(r,p,answer){
  r.readyVotes=r.readyVotes||new Set(); // no game played here yet
  dropFromRematch(r,p,"⛔ "+answer.error,{suspended:{category:answer.category,until:answer.until}});
  if(r.players.length+r.pending.length===0) deleteRoom(r); else checkAbandoned(r);
}
// Before the first deal: everybody at the table is checked, also who joins
// meanwhile. → true when the game may start
async function clearToStart(r){
  const verified=new Set();
  for(;;){
    const seated=r.players.filter(q=>!verified.has(q));
    if(seated.length===0) return true;
    const s=await suspensions.read(seated.map(q=>q.userId));
    if(rooms[r.code]!==r||r.started) return false;
    if(!s.ok) return false;
    seated.forEach(q=>{
      verified.add(q);
      const a=s.active.get(q.userId);
      if(a&&r.players.includes(q)) dropSuspended(r,q,suspendedAnswer(a));
    });
    if(rooms[r.code]!==r) return false;
  }
}

// Only one player is left: the room waits for new players with the same code
// (they become the host), or the player goes back to the lobby.
function goAlone(r){
  if(r.readyTimer&&r.readyTimer!==true) clearTimeout(r.readyTimer);
  r.readyTimer=null;
  const p=[...r.players,...r.pending][0];
  if(!p){ deleteRoom(r); return; }
  r.players=[p]; r.pending=[];
  p.hand=[]; p.disconnected=p.disconnected||false;
  r.started=false; r.roundEnded=false; r.phase="waiting";
  r.roundNum++;          // money operation ids of the next game stay new
  r.host=p.seat;
  r.scores={0:0,1:0,2:0,3:0};
  r.readyVotes=new Set(); r.rematchLeft=[];
  r.deck=[]; r.discard=[]; r.playerDiscards={0:[],1:[],2:[],3:[]};
  r.lastResult=null; r.lastSettled=null; r.dealAt=null;
  r.surrendered=new Set(); r.drawnSeats=new Set();
  io.to(r.code).emit("rematchAlone",{code:r.code,seat:p.seat,host:p.seat});
  io.to(r.code).emit("roomUpdate",roomInfo(r.code));
  checkAbandoned(r);
}

function startNextRound(code){
  const r=rooms[code];
  if(!r||shutdown.active) return;
  // A37: roundEnded alone says whether a next round may start. It turns false here,
  // so a second call (timer + last vote) does nothing.
  if(!r.roundEnded) return;
  // Players who lost the connection between games and didn't come back
  // (Pika 02: also those who were waiting for this deal)
  const gone=[...r.players,...r.pending].filter(p=>p.disconnected);
  if(gone.length>0){
    r.players=r.players.filter(p=>!p.disconnected);
    r.pending=r.pending.filter(p=>!p.disconnected);
    gone.forEach(p=>{ if(p.graceTimer){ clearTimeout(p.graceTimer); p.graceTimer=null; } io.to(code).emit("playerLeft",{name:p.name}); });
    passHost(r);
    if(r.players.length+r.pending.length===0){ deleteRoom(r); return; }
    if(r.players.length+r.pending.length<2){ goAlone(r); return; }
  }
  r.roundEnded=false; // votes closed until next gameFinished
  if(r.readyTimer&&r.readyTimer!==true) clearTimeout(r.readyTimer);
  r.readyTimer=null;
  r.readyVotes=new Set();
  r.rematchLeft=[];
  // Merge pending into active
  if(r.pending.length>0){
    r.pending.forEach(p=>r.players.push(p));
    r.pending=[];
  }
  // Exactly one rotation per round (startNextRound runs once per round end)
  r.dealer=nextDealerSeat(r);
  r.roundNum++;
  io.to(code).emit("roomUpdate",roomInfo(code));
  dealRound(code);
}

io.on("connection",(socket)=>{
  console.log("Connected:",socket.id);
  // B4: at most ~20 messages a second; a connection that keeps flooding is closed
  const limiter=new EventLimiter();
  const onFlood=()=>{
    if(limiter.dropped===1) console.log("Too many messages:",socket.id);
    if(limiter.dropped>=200) socket.disconnect(true);
  };
  const on=(event,fn)=>socket.on(event,safeHandler(event,fn,event==="disconnect"?null:limiter,onFlood));
  // Pika 04: why the connection closed. "client namespace disconnect" = the
  // game itself closed it (exit button: leaveRoom + disconnect). socket.io runs
  // events one tick later, so a leaveRoom sent just before the disconnect can be
  // dropped; this reason still tells that the player left on purpose. A lost
  // internet / locked phone gives "transport close" or "ping timeout".
  let closeReason=null;
  socket.on("disconnect",(reason)=>{ closeReason=reason; });

  // A8: one socket = one seat. A second create/join/find from the same
  // connection (double click, or a click while the first is still checking the
  // account) used to make an extra room nobody could leave. It is refused now.
  let joining=false;
  let wrongCodes=0;   // B8: wrong room codes tried on this connection
  function alreadyInRoom(cb){
    if(joining||getRoomBySocket(socket.id)){ cb({error:"Je tashmë në një dhomë"}); return true; }
    joining=true;
    return false;
  }
  // Online play only with an account checked by Supabase (never as a guest).
  // Returns the account id, or null after answering the player with an error:
  //   AUTH_REQUIRED    – no/invalid/expired/anonymous session → log in
  //   AUTH_UNAVAILABLE – the check could not be done now → try again
  //   SUSPENDED        – Pika 99: suspended from online play (reason and end)
  // After the wait, the connection must still be open and not seated anywhere
  // (a rejoin may have seated it meanwhile).
  async function signIn(accessToken,cb){
    let v,sus=null;
    try{
      v=await verifyAccount(accessToken);
      if(v.status==="ok"&&suspensions.enabled) sus=await suspensions.of(v.userId);
    } finally{ joining=false; }
    if(v.status==="unavailable"||(sus&&!sus.ok)){ cb(AUTH_UNAVAILABLE); return null; }
    if(v.status!=="ok"){ cb(AUTH_REQUIRED); return null; }
    if(sus?.answer){ cb(sus.answer); return null; }
    if(!socket.connected) return null;
    if(getRoomBySocket(socket.id)){ cb({error:"Je tashmë në një dhomë"}); return null; }
    return v.userId;
  }

  on("createRoom",async({playerName,tableId,accessToken},cb)=>{
    if(alreadyInRoom(cb)) return;
    const userId=await signIn(accessToken,cb);
    if(!userId) return;
    const code=makeCode(rooms);
    rooms[code]=newRoom(tableId);
    rooms[code].code=code;
    rooms[code].players.push({id:socket.id,token:crypto.randomUUID(),name:playerName,seat:0,hand:[],userId});
    socket.join(code);
    cb({code,seat:0,pending:false,token:rooms[code].players[0].token});
    io.to(code).emit("roomUpdate",roomInfo(code));
  });

  on("joinRoom",async({playerName,code:typed,accessToken},cb)=>{
    // B8: guessing codes is limited per connection and per address
    const addr=clientAddress(socket);
    if(wrongCodes>=MAX_WRONG_CODES_PER_SOCKET||joinLimiter.blocked(addr)){
      cb({error:"Shumë kode të gabuara. Provo përsëri pas pak minutash."});
      return;
    }
    if(alreadyInRoom(cb)) return;
    const userId=await signIn(accessToken,cb);
    if(!userId) return;
    const code=normalizeCode(typed);
    const r=rooms[code];
    if(!r){
      wrongCodes++;
      joinLimiter.fail(addr);
      cb({error:"Dhoma nuk ekziston"});
      return;
    }
    if(hasAccount(r,userId)){cb({error:"Je tashmë në këtë dhomë (në një dritare tjetër)"});return;}
    const total=r.players.length+r.pending.length;
    if(total>=4){cb({error:"Dhoma është e plotë"});return;}

    const taken=[...r.players,...r.pending].map(p=>p.seat);
    const seat=[0,1,2,3].find(s=>!taken.includes(s));

    // Notify existing players (push shows only if they're away from the tab)
    sendPush(r.players.map(p=>p.userId),"Maçung 🃏",`${playerName} hyri në dhomën ${code}!`,fetch,userId);

    if(r.started){
      r.pending.push({id:socket.id,token:crypto.randomUUID(),name:playerName,seat,hand:[],userId});
      socket.join(code);
      cb({code,seat,pending:true,token:r.pending[r.pending.length-1].token});
      socket.emit("waitingForRound",{message:"⏳ Duke pritur fundin e raundeve..."});
      if(rematchOpen(r)) setImmediate(()=>sendRematch(r));
    } else {
      r.players.push({id:socket.id,token:crypto.randomUUID(),name:playerName,seat,hand:[],userId});
      socket.join(code);
      cb({code,seat,pending:false,token:r.players[r.players.length-1].token});
    }
    io.to(code).emit("roomUpdate",roomInfo(code));
  });

  on("findRoom",async({playerName,tableId,accessToken},cb)=>{
    if(alreadyInRoom(cb)) return;
    const userId=await signIn(accessToken,cb);
    if(!userId) return;
    const open=Object.values(rooms).find(r=>
      !r.started&&r.tableId===tableId&&(r.players.length+r.pending.length)<4&&!hasAccount(r,userId)
    );
    if(open){
      const taken=open.players.map(p=>p.seat);
      const seat=[0,1,2,3].find(s=>!taken.includes(s));
      // Notify existing players
      sendPush(open.players.map(p=>p.userId),"Maçung 🃏",`${playerName} hyri në dhomën ${open.code}!`,fetch,userId);
      open.players.push({id:socket.id,token:crypto.randomUUID(),name:playerName,seat,hand:[],userId});
      socket.join(open.code);
      cb({code:open.code,seat,pending:false,token:open.players[open.players.length-1].token});
      io.to(open.code).emit("roomUpdate",roomInfo(open.code));
    } else {
      const code=makeCode(rooms);
      rooms[code]=newRoom(tableId);
      rooms[code].code=code;
      rooms[code].players.push({id:socket.id,token:crypto.randomUUID(),name:playerName,seat:0,hand:[],userId});
      socket.join(code);
      cb({code,seat:0,pending:false,token:rooms[code].players[0].token});
      io.to(code).emit("roomUpdate",roomInfo(code));
    }
  });

  // Short-lived reactions only. Seat and recipients come from this room.
  // One reaction every 2 seconds per player (kept on the seat, so a reconnect
  // does not skip the pause) and per connection.
  let nextReaction = 0;
  on("reaction", ({code,roundNum,emoji,phrase},reply)=>{
    // Send only known phrase IDs; emoji and phrases share the cooldown.
    const quick=phrase!==undefined;
    const allowed=quick
      ? emoji===undefined && ["hello","goodLuck","wellPlayed","thanks"].includes(phrase)
      : REACTION_EMOJIS.includes(emoji);
    const r=rooms[code];
    const now=Date.now();
    if(!r?.started || r.roundEnded || r.roundNum!==roundNum ||
       !allowed || now<nextReaction)
      return reply(false);
    const sender=r.players.find(p=>p.id===socket.id && !p.disconnected);
    if(!sender?.userId || r.surrendered.has(sender.seat) || now<(sender.nextReaction||0)) return reply(false);
    nextReaction=sender.nextReaction=now+REACTION_COOLDOWN_MS;
    const content=quick ? {phrase} : {emoji};
    for(const player of r.players) if(!player.disconnected)
      io.to(player.id).volatile.emit("reaction",{seat:sender.seat,roundNum,...content});
    reply(true);
  });

  // Pika 49: block or report a seated player (resolved by the server).
  attachPlayerSafety(on,socket,rooms);
  attachPublicProfile(on,socket,rooms);

  on("startGame",({code})=>{
    const r=rooms[code];
    if(!r||r.started) return;
    const p=r.players.find(p=>p.id===socket.id);
    if(!p||p.seat!==r.host) return;
    if(r.players.length<2){socket.emit("error","Duhen të paktën 2 lojtarë");return;}
    // the room's creator deals the first round
    if(!suspensions.enabled){ r.dealer=r.host; dealRound(code); return; }
    if(r.startChecking) return;
    r.startChecking=true;
    return clearToStart(r).then(ok=>{
      if(rooms[code]!==r||r.started) return;
      // the creator is still here and still the creator, and there are players
      const host=r.players.includes(p)&&!p.disconnected&&p.seat===r.host;
      if(!ok){ if(host) socket.emit("startRefused",{message:AUTH_UNAVAILABLE.error}); return; }
      if(!host||r.players.length<2) return;
      r.dealer=r.host;
      dealRound(code);
    }).finally(()=>{ r.startChecking=false; });
  });

  on("drawDeck",({code})=>{
    const r=rooms[code];
    if(!r||!r.started||r.roundEnded) return;
    const p=r.players.find(p=>p.id===socket.id);
    if(!p||r.surrendered.has(p.seat)) return;
    if(r.current!==p.seat||r.phase!=="draw"||r.hasDrawn) return;
    if(!refillDeck(r)) return;
    const card=r.deck.shift();
    p.hand.push(card);
    r.hasDrawn=true;r.phase="discard";
    r.drawnSeats.add(p.seat);
    broadcast(code);
  });

  on("drawDiscard",({code})=>{
    const r=rooms[code];
    if(!r||!r.started||r.roundEnded) return;
    const p=r.players.find(p=>p.id===socket.id);
    if(!p||r.surrendered.has(p.seat)) return;
    if(r.current!==p.seat||r.phase!=="draw"||r.hasDrawn||r.discard.length===0) return;
    const card=r.discard.pop();
    p.hand.push(card);
    // Pika 07: the card leaves the place of whoever threw it (not the taker's)
    syncShownDiscards(r);
    r.hasDrawn=true;r.phase="discard";
    r.drawnSeats.add(p.seat);
    broadcast(code);
  });

  on("discardCard",({code,cardIdx,cardId})=>{
    const r=rooms[code];
    if(!r||!r.started||r.roundEnded) return;
    const p=r.players.find(p=>p.id===socket.id);
    if(!p||r.surrendered.has(p.seat)) return;
    if(r.current!==p.seat||r.phase!=="discard") return;
    // Find by cardId first (more reliable), fallback to cardIdx
    let card;
    if(cardId){
      const idx=p.hand.findIndex(c=>c.id===cardId);
      if(idx===-1) return;
      card=p.hand.splice(idx,1)[0];
    } else {
      if(!Number.isInteger(cardIdx)||cardIdx<0||cardIdx>=p.hand.length) return;
      card=p.hand.splice(cardIdx,1)[0];
    }
    if(!card) return;
    // STRICT: never allow Joker discard
    if(card.isJoker){
      p.hand.push(card); // put it back
      return;
    }
    r.discard.push(card);
    r.playerDiscards[p.seat].push(card);
    r.current=nextSeat(r.current,activeSeats(r));
    r.phase="draw";r.hasDrawn=false;
    broadcast(code);
  });

  // Dorëzim: only on the player's own turn, before their first draw of the round
  // (the dealer's first draw comes after his opening discard). The player pays
  // the table's surrender fee and sits out until the next round.
  on("surrender",({code})=>{
    const r=rooms[code];
    if(!r||!r.started||r.roundEnded) return;
    const p=r.players.find(p=>p.id===socket.id);
    if(!p||r.current!==p.seat||r.phase!=="draw"||r.hasDrawn) return;
    if(r.drawnSeats.has(p.seat)||r.surrendered.has(p.seat)) return;
    const table=TABLES.find(t=>t.id===r.tableId)||TABLES[0];
    r.surrendered.add(p.seat);
    r.surrenderFees[p.seat]=table.surrender;
    r.surrenderPot+=table.surrender;
    r.scores[p.seat]+=table.surrender;
    r.surrenderDebits[p.seat]=chargeAccount(p, table.surrender, opId(r,r.roundNum,"s",p.seat));
    r.surrenderUsers[p.seat]=p.userId||null;
    if(!r.surrenderNames) r.surrenderNames={};
    r.surrenderNames[p.seat]=p.name;
    r.surrenderPlayers[p.seat]=p;
    io.to(code).emit("playerSurrendered",{seat:p.seat,name:p.name,fee:table.surrender});
    const active=activeSeats(r);
    if(active.size===1){ endRoundBySurrender(code,[...active][0]); return; }
    r.current=nextSeat(p.seat,active);
    r.phase="draw";r.hasDrawn=false;
    broadcast(code);
  });

  on("finishGame",({code,type,localHand})=>{
    const r=rooms[code];
    if(!r||!r.started||r.roundEnded) return; // a round is paid only once
    const p=r.players.find(p=>p.id===socket.id);
    if(!p||r.surrendered.has(p.seat)) return;
    const kind=type==="macung"?"macung":"kent";
    // Only on the player's own turn with 15 cards (after drawing, before
    // discarding), and only with a hand that really is Maçung / Kent
    const hand=orderedHand(p, localHand);
    // Pika 09: the screen showed cards the server doesn't have for this player
    if(!hand&&r.current===p.seat) report("WARNING","sync.hand","player's screen and server disagree on the hand",{room:roomRef(code),seat:p.seat,round:r.roundNum});
    const valid=r.current===p.seat&&r.phase==="discard"&&p.hand.length===15&&hand&&
      (kind==="macung"?isMacung(hand):(isKent(hand)||isMacung(hand)));
    if(!valid){
      socket.emit("finishRejected",{message:kind==="macung"?"❌ Dora nuk është Maçung":"❌ Dora nuk është Kënt"});
      broadcast(code); // puts back what the player's screen already changed (e.g. the card set aside for Kent)
      return;
    }
    const table=TABLES.find(t=>t.id===r.tableId)||TABLES[0];
    const val=table[kind];
    const n=r.players.length;
    const shown=Array.isArray(localHand)&&localHand.length>0?hand.slice(0,localHand.length):p.hand;
    // Round is over → votes for next round are now allowed (settleRound sets roundEnded)
    const payments=settleRound(r, p.seat, val, val, {type:kind, winnerHand:shown});
    if(!payments) return; // Korrigjimi 01: this round was already settled
    r.lastResult={
      type:kind,winner:p.seat,val,
      winnerName:p.name,
      winnerHand: shown,
      scores:r.scores,
      playerCount:n,
      payments,
      surrendered:[...r.surrendered],
      ...nextDealerInfo(r),
      roundNum:r.roundNum,
    };
    io.to(code).emit("gameFinished",r.lastResult);
    beginRematch(r);
  });

  // A player's connection came back (phone was locked / app in background):
  // the client sends the token it got when it joined and takes its seat again.
  // Pika 11: also after a page refresh (fresh:true) — the page has no game state
  // yet, so the server sends the table, my cards and the last result again.
  on("rejoinRoom",async({code,token,fresh,accessToken}={},cb)=>{
    const reply=typeof cb==="function"?cb:()=>{};
    if(typeof code!=="string"||typeof token!=="string"||token.length>64){ reply({error:"Nuk je më në këtë dhomë"}); return; }
    const seatOf=()=>{ const r=rooms[code]; return r&&[...r.players,...r.pending].find(x=>x.token===token); };
    if(!seatOf()){ reply({error:"Nuk je më në këtë dhomë"}); return; }
    // Pika 11: one connection = one seat; a connection already sitting elsewhere can't take this one
    const otherRoom=()=>{ const o=getRoomBySocket(socket.id); return o&&o.code!==code; };
    if(otherRoom()){ reply({error:"Je tashmë në një dhomë tjetër"}); return; }
    // The seat token alone is not enough: the session must be the same checked
    // account that owns the seat. Nothing changes for the seat's owner (no
    // move, no sessionTaken, no cards/result/balance) before this succeeds.
    const v=await verifyAccount(accessToken);
    if(v.status==="unavailable"){ reply(AUTH_UNAVAILABLE); return; }
    if(v.status!=="ok"){ reply(AUTH_REQUIRED); return; }
    const sus=suspensions.enabled?await suspensions.of(v.userId):null;
    // after the wait: still connected, the room and the seat still there, not seated elsewhere
    if(!socket.connected) return;
    const r=rooms[code];
    const p=seatOf();
    if(!p){ reply({error:"Nuk je më në këtë dhomë"}); return; }
    if(!p.userId||p.userId!==v.userId){ reply(SEAT_OTHER_ACCOUNT); return; }
    // Pika 99: a suspended player comes back only to finish the round they are in.
    // The same when the suspensions could not be read: the round goes on, but a
    // player who waits (or is between rounds) tries again. The seat stays as it was.
    if(sus&&!(r.started&&!r.roundEnded&&!r.pending.includes(p))){
      if(sus.answer){ reply(sus.answer); return; }
      if(!sus.ok){ reply(AUTH_UNAVAILABLE); return; }
    }
    if(otherRoom()){ reply({error:"Je tashmë në një dhomë tjetër"}); return; }
    // Pika 11: the same seat opened in a second tab (or the old page still alive):
    // the newest page plays, the older one is told and leaves the room's broadcasts.
    // Same seat, same token → never a second player and never a second payment.
    if(p.id&&p.id!==socket.id){
      const old=io.sockets.sockets.get(p.id);
      if(old){ old.emit("sessionTaken"); old.leave(code); }
    }
    // Pika 09: many reconnects of one player in a short time (bad connection)
    const t=Date.now();
    p.rejoins=(p.rejoins||[]).filter(x=>t-x<10*60*1000); p.rejoins.push(t);
    if(p.rejoins.length===5) report("WARNING","reconnect.repeated","player reconnected 5 times in 10 minutes",{room:roomRef(code),seat:p.seat});
    const wasOffline=p.disconnected;
    p.id=socket.id;
    p.disconnected=false;
    p.offlineAt=null;
    if(p.graceTimer){ clearTimeout(p.graceTimer); p.graceTimer=null; }
    if(r.abandonTimer){ clearTimeout(r.abandonTimer); r.abandonTimer=null; }
    socket.join(code);
    if(wasOffline) socket.to(code).emit("playerBack",{name:p.name});
    // Only the rejoining player's own turn gets a new timer; the others' turns
    // keep the time they already had
    if(r.current===p.seat) scheduleAutoMove(r);
    const pending=r.pending.includes(p);
    reply({code,seat:p.seat,pending});
    // Korrigjimi 01: the last confirmed balance again (may have been missed offline)
    if(wasOffline&&Number.isInteger(p.balance)) socket.emit("balanceUpdate",{balance:p.balance});
    io.to(code).emit("roomUpdate",roomInfo(code));
    // Pika 11: a refreshed page has nothing on screen → the table as it is now
    // (also between rounds and for a player waiting for the next round)
    if(fresh===true&&r.started&&(pending||r.roundEnded)){
      socket.emit("gameUpdate",gameState(r));
      if(!pending) socket.emit("yourHand",{hand:p.hand});
    }
    // Only during a running round: after the round, the next deal sends the new state
    if(r.started&&!pending&&!r.roundEnded){
      socket.emit("gameUpdate",gameState(r));
      socket.emit("yourHand",{hand:p.hand});
    }
    // Pika 03: back after the round ended → the result again (the client shows
    // it only if it missed it), so nobody waits on a table that no longer plays
    if(r.started&&!pending&&r.roundEnded&&r.lastResult&&r.lastResult.roundNum===r.roundNum){
      socket.emit("roundResult",r.lastResult);
      // Korrigjimi 01: the confirmed amounts too, if they missed paymentsSettled
      if(r.lastSettled&&r.lastSettled.roundNum===r.roundNum) socket.emit("paymentsSettled",r.lastSettled);
      if(r.readyVotes) socket.emit("readyUpdate",{ready:r.readyVotes.size,total:r.players.length});
    }
    // Pika 48: the rematch list and the time left (also to the others: back online)
    if(rematchOpen(r)) sendRematch(r);
    // Someone left for good while nobody was online: the round goes on now
    if(r.afterLeaveName) afterLeave(r,r.afterLeaveName);
  });

  // Pika 48: "Luaj përsëri". Older pages send "newRound" for the same thing.
  // The answer says why a player can't (not enough chips / balance not read).
  async function acceptRematch({code},reply){
    const r=rooms[code];
    if(!r||!rematchOpen(r)) return reply({error:"Loja e re nuk pret më përgjigje."});
    // A33: only a player seated in this room may answer
    const p=r.players.find(x=>x.id===socket.id);
    if(!p) return reply({error:"Nuk je në këtë tavolinë."});
    if(r.readyVotes.has(p.seat)) return reply({ok:true});
    if(r.rematchChecking.has(p.seat)) return reply({busy:true});
    r.rematchChecking.add(p.seat);
    const round=r.roundNum;
    let c,sus;
    try{ [c,sus]=await Promise.all([enoughChips(r,p),suspensions.of(p.userId)]); } finally{ r.rematchChecking?.delete(p.seat); }
    if(!rematchOpen(r)||r.roundNum!==round||!r.players.includes(p)) return reply({error:"Loja e re nuk pret më përgjigje."});
    if(sus.answer) return reply(sus.answer);
    if(!sus.ok) return reply(AUTH_UNAVAILABLE);
    if(!c.ok) return reply({error:c.reason,need:c.need,balance:c.balance??null});
    r.readyVotes.add(p.seat);
    sendRematch(r);
    reply({ok:true});
    maybeStartRematch(r);
  }
  on("newRound",acceptRematch);
  on("rematchAccept",acceptRematch);

  // A6: the player pressed exit / "Lobi" / back. Unlike a dropped connection,
  // this is on purpose: the seat is freed now and the others are told.
  on("leaveRoom",()=>{
    const r=getRoomBySocket(socket.id);
    if(!r) return;
    removePlayer(r,true,socket.id);
    socket.leave(r.code);
  });

  on("disconnect",()=>{
    const r=getRoomBySocket(socket.id);
    if(!r) return;
    removePlayer(r,closeReason==="client namespace disconnect",socket.id);
  });

  // Takes this socket's player out of room r. A dropped connection (onPurpose
  // false) keeps the seat while the player has no turn (surrendered or round
  // over) so they can reconnect; leaving on purpose never keeps it.
  function removePlayer(r,onPurpose,id){
    // Capture who left BEFORE removing them
    const leaver=r.players.find(p=>p.id===id);
    // A38: a player still waiting for the next round (pending) has a name too
    const pendingLeaver=r.pending.find(p=>p.id===id);
    const leaverName=(leaver||pendingLeaver)?.name||"Lojtari";
    const leaverSeat=leaver?leaver.seat:null;
    // Out of this round (surrendered) or the round is over: they have no turn
    // until the next deal, so the seat is kept for them to reconnect. Only a
    // player still missing when the next round starts leaves the game.
    // Pika 03: the seat is kept even when everyone else is offline too
    // (checkAbandoned deletes the room once every kept seat's time is over)
    if(!onPurpose&&leaver&&r.started&&(r.roundEnded||r.surrendered.has(leaver.seat))){
      leaver.disconnected=true;
      leaver.offlineAt=Date.now();
      // Pika 02: the others are told here too (no countdown: the seat is kept until the next deal)
      io.to(r.code).emit("playerOffline",{name:leaverName});
      sendRematch(r);
      console.log("Disconnected (seat kept):",id);
      checkAbandoned(r);
      return;
    }
    // A4: dropped in the middle of a round → keep the seat for a short while so
    // the player can come back (the client rejoins by itself). Their turns are
    // played by scheduleAutoMove meanwhile; if they are still away after the
    // grace time they leave the game the normal way.
    if(!onPurpose&&leaver&&r.started&&!r.roundEnded){
      leaver.disconnected=true;
      leaver.offlineAt=Date.now();
      io.to(r.code).emit("playerOffline",{name:leaverName,seconds:Math.round(RECONNECT_GRACE_MS/1000)});
      if(leaver.graceTimer) clearTimeout(leaver.graceTimer);
      leaver.graceTimer=setTimeout(()=>{
        leaver.graceTimer=null;
        if(rooms[r.code]!==r||!leaver.disconnected||!r.players.includes(leaver)) return;
        // Round already over: the next deal drops them (seat kept like above)
        if(r.roundEnded) return;
        removePlayer(r,true,leaver.id);
      },RECONNECT_GRACE_MS);
      // Pika 03: only the dropped player's own turn gets the offline timer;
      // another player's turn keeps the time it already had
      if(r.current===leaver.seat) scheduleAutoMove(r);
      console.log("Disconnected mid-round (seat kept):",id);
      checkAbandoned(r);
      return;
    }
    // Pika 02: a player waiting for the next round (pending) who loses the
    // connection keeps the place until that deal; startNextRound drops them if
    // they are still away then
    if(!onPurpose&&pendingLeaver&&r.started){
      pendingLeaver.disconnected=true;
      pendingLeaver.offlineAt=Date.now();
      io.to(r.code).emit("playerOffline",{name:leaverName});
      console.log("Disconnected while waiting (place kept):",id);
      checkAbandoned(r);
      return;
    }
    if(leaver&&leaver.graceTimer){ clearTimeout(leaver.graceTimer); leaver.graceTimer=null; }
    // B6: leaving in the middle of a round doesn't get you out of paying: the
    // player is charged like the other losers when the round ends
    if(leaver&&r.started&&!r.roundEnded&&!r.surrendered.has(leaver.seat)){
      if(!r.leavers) r.leavers=[];
      r.leavers.push(leaver);
    }
    r.players=r.players.filter(p=>p.id!==id);
    r.pending=r.pending.filter(p=>p.id!==id);
    // Pika 03: seats kept for players who are offline stay until their own
    // time is over (checkAbandoned below), even when nobody online is left
    if(!r.started&&!anyOnline(r)){ r.players=[]; r.pending=[]; }
    if(r.players.length===0&&r.pending.length===0){
      deleteRoom(r);
    } else {
      // The creator left before the start → the next player in turn order (0→3→2→1) can start the game
      // Pika 48: also after the start (the role is needed again between games)
      if(leaverSeat===r.host||!(leaver||pendingLeaver)||![...r.players,...r.pending].some(p=>p.seat===r.host)) passHost(r);
      if(rematchOpen(r)&&(leaver||pendingLeaver)) r.rematchLeft.push({seat:(leaver||pendingLeaver).seat,name:leaverName});
      io.to(r.code).emit("playerLeft",{name:leaverName});
      io.to(r.code).emit("roomUpdate",roomInfo(r.code));
      // A35 / B6 / A36 / last player / leaver's turn (see afterLeave)
      afterLeave(r,leaverName);
      checkAbandoned(r);
      // Pika 48: the rematch list shows who left; the others may start now
      if(rematchOpen(r)){
        const seated=new Set(r.players.map(p=>p.seat));
        r.readyVotes=new Set([...r.readyVotes].filter(s=>seated.has(s)));
        sendRematch(r);
        maybeStartRematch(r);
      }
    }
    console.log(onPurpose?"Left room:":"Disconnected:",id);
  }
});

// Pika 14: players online now (see presence.js). Its own namespace, so the
// game events and rooms are untouched. Public counts remain anonymous.
const presenceNs=io.of("/presence");
const presence=new Presence({
  throttleMs:Number(process.env.PRESENCE_THROTTLE_MS)||2000,
  onChange:snap=>presenceNs.emit("online",snap),
});
// Pika 98: read by the administrator's panel only, never sent over Socket.IO
const monitoring=createMonitoring({rooms,presence,tables:TABLES});
presenceNs.on("connection",async(socket)=>{
  const {token,guest}=socket.handshake.auth||{};
  const userId=typeof token==="string"&&token?await verifyUser(token):null;
  if(!socket.connected) return; // closed while the account was checked
  const wasOnline=!!userId&&[...presence.sockets.values()].some(s=>s.userId===userId);
  if(!presence.add(socket.id,{userId,guestId:guest,address:clientAddress(socket)})){ socket.disconnect(true); return; }
  socket.on("disconnect",()=>{
    presence.remove(socket.id);
    if(userId&&![...presence.sockets.values()].some(s=>s.userId===userId)) push.wentOffline(userId);
  });
  // Pika 92: first open page of this account → friends who asked for it get «… sapo hyri online»
  if(userId&&!wasOnline){
    const online=new Set();
    for(const s of presence.sockets.values()) if(s.userId) online.add(s.userId);
    push.cameOnline(userId,online).catch(()=>{});
  }
  if(userId) attachFriends(socket,presence,rooms,offset=>friendIds(token,offset));
  if(userId) attachInvites(socket,userId,rooms,presence,presenceNs,offset=>friendIds(token,offset),push);
  if(userId) attachFriendPush(socket,userId,push);
  socket.emit("online",presence.snapshot());
});

// ── Safe shutdown (shutdown.js) ────────────────────────────────────────────
// A round that is still being played can't go on after the restart (tables live
// in memory): it is cancelled. Nobody pays, it enters no stats and no history,
// and a surrender fee goes back to the player it was surely taken from: once,
// with its own operation id ("-r-"), only the amount the database confirmed.
function cancelRound(r){
  const where={room:roomRef(r.code),round:r.roundNum};
  io.to(r.code).emit("gameEnded",{message:"🔄 Serveri po rifillon — raundi u anulua"});
  const fees=Object.entries(r.surrenderDebits||{});
  if(!fees.length) report("WARNING","shutdown.round","round cancelled by the shutdown, no chips moved",where);
  for(const [seat,debit] of fees){
    const p=r.surrenderPlayers[seat], op=opId(r,r.roundNum,"r",seat), user=userRef(p.userId);
    // a fee still being saved is waited for
    shutdown.track(debit.then(async x=>{
      if(x.status==="unknown") return report("CRITICAL","shutdown.round","round cancelled: the surrender fee may have been taken, not returned — check the database before any fix",{...where,user,requested:x.requested,op:x.op,result:"unknown"});
      if(x.status!=="ok"||!(x.debited>0)) return; // guest, empty account or refused: nothing was taken
      const back=await payAccount(p,x.debited,op);
      if(back==="ok") report("WARNING","shutdown.round","round cancelled by the shutdown, surrender fee returned",{...where,user,amount:x.debited,op});
      else report("CRITICAL","shutdown.round",back==="unknown"
        ?"round cancelled: the returned surrender fee may or may not be saved — check the database before any fix"
        :"round cancelled: the surrender fee surely was not returned (fix by hand once)",{...where,user,due:x.debited,op,result:back});
    }),{kind:"refund",...where,user,op});
  }
}
const shutdown=createShutdown({report,
  onStart(){
    server.close(()=>{}); // no new connections; the open ones still get their results
    // no automatic move, exit or new game from a timer
    for(const r of Object.values(rooms)) if(r.started&&!r.roundEnded) cancelRound(r);
    for(const r of Object.values(rooms)){
      for(const t of [r.autoMoveTimer,r.readyTimer,r.abandonTimer,...[...r.players,...r.pending].map(p=>p.graceTimer)]) if(t&&t!==true) clearTimeout(t);
    }
  },
});
for(const signal of ["SIGTERM","SIGINT"]) process.on(signal,()=>shutdown.begin(signal));

// Last safety net: log anything that still slips through instead of exiting
process.on("uncaughtException",e=>{ console.error("uncaughtException:",e); report("CRITICAL","server.crash","uncaughtException: "+(e&&e.message),{stack:shortStack(e)}); });
process.on("unhandledRejection",e=>{ console.error("unhandledRejection:",e); report("CRITICAL","server.crash","unhandledRejection: "+(e&&e.message),{stack:shortStack(e)}); });
io.engine.on("connection_error",e=>report("WARNING","socket.connect","socket.io connection error: "+(e&&e.message),{status:e&&e.code}));

// Pika 09: tables that stopped moving
const watchdog=setInterval(()=>watchRooms(rooms,{turnMs:Math.max(TURN_TIMEOUT_MS,OFFLINE_TURN_MS)}),Number(process.env.MONITOR_WATCH_MS)||30000);
if(watchdog.unref) watchdog.unref();

const PORT=process.env.PORT||3001;
server.listen(PORT,()=>{
  console.log(`Macung server on port ${PORT}`);
  // Only exactly "1" turns it on; without this line a wrong value looks like "nobody played"
  console.log(`Game history: ${process.env.GAME_HISTORY==="1"?"on":"OFF (GAME_HISTORY is not 1)"}`);
});
