// A40: exact meld solver for Kent / Maçung (no slice() limits).
// Finds the arrangement that covers the most cards (real cards + jokers used);
// among equally good ones it prefers one that has a meld of 4+ cards.
// Melds (same rules as before):
//  - group: one value, different suits: 3 or 4 real cards, or 2 real + 1 joker
//  - series: one suit, consecutive ranks (A low 1 or high 14, no wrap), 3+ long,
//    at least 2 real cards; jokers fill gaps or extend the ends
const VALUE_ORDER = {A:1,"2":2,"3":3,"4":4,"5":5,"6":6,"7":7,"8":8,"9":9,"10":10,J:11,Q:12,K:13};

function solveMelds(hand){
  const real = hand.filter(c=>!c.isJoker);
  const jkrs = hand.filter(c=>c.isJoker);
  const jkCount = jkrs.length;
  const n = real.length;
  const rank = real.map(c=>VALUE_ORDER[c.value]||0);
  const memo = new Map();

  // lowest-index free card of this suit/rank (copies of the same card are interchangeable)
  function find(mask, suit, r){
    const rv = r===14?1:r;
    for(let i=0;i<n;i++) if((mask>>i)&1 && real[i].suit===suit && rank[i]===rv) return i;
    return -1;
  }

  // Every meld that contains card i, built from free cards (mask) and up to j jokers
  function meldsWith(i, mask, j){
    const out = [];
    const c = real[i];
    // Groups
    const others = [];
    const seenSuit = new Set([c.suit]);
    for(let k=0;k<n;k++){
      if(k===i||!((mask>>k)&1)) continue;
      if(real[k].value!==c.value||seenSuit.has(real[k].suit)) continue;
      seenSuit.add(real[k].suit); others.push(k);
    }
    const m = others.length;
    for(let sub=1; sub<(1<<m); sub++){
      const pick = others.filter((_,b)=>(sub>>b)&1);
      if(pick.length===2||pick.length===3) out.push({idx:[i,...pick], jUsed:0, type:"group"});
      else if(pick.length===1&&j>=1) out.push({idx:[i,...pick], jUsed:1, type:"group"});
    }
    // Series
    const r0 = rank[i];
    const positions = r0===1 ? [1,14] : [r0];
    for(const p of positions){
      for(let lo=1; lo<=p; lo++){
        for(let hi=p; hi<=14; hi++){
          if(hi-lo+1>14) continue;
          if(lo===1&&hi===14) continue; // A can't be low and high at once
          const slots = [];
          let ok = true;
          for(let r=lo; r<=hi; r++){
            if(r===p){ slots.push(i); continue; }
            const k = find(mask & ~(1<<i), c.suit, r);
            slots.push(k);
          }
          // endpoints must be real cards
          if(slots[0]===-1||slots[slots.length-1]===-1) ok=false;
          if(!ok) continue;
          // a free card in a middle slot may still be replaced by a joker
          const gaps = slots.filter(k=>k===-1).length;
          if(gaps>j) continue;
          const swappable = slots.map((k,pos)=>pos>0&&pos<slots.length-1&&k!==-1&&k!==i?pos:-1).filter(x=>x>=0);
          const maxSwap = Math.min(j-gaps, swappable.length);
          const variants = [];
          (function choose(start, chosen){
            variants.push(chosen.slice());
            if(chosen.length>=maxSwap) return;
            for(let t=start;t<swappable.length;t++){ chosen.push(swappable[t]); choose(t+1, chosen); chosen.pop(); }
          })(0, []);
          for(const sw of variants){
            const swSet = new Set(sw);
            const idx = slots.filter((k,pos)=>k!==-1&&!swSet.has(pos));
            if(idx.length<2) continue;
            const used = gaps + sw.length;
            const len = slots.length;
            const room = 14 - len; // extra jokers before/after, still within A..A
            for(let extra=0; extra<=Math.min(j-used, room); extra++){
              if(len+extra<3) continue;
              out.push({idx, jUsed:used+extra, type:"series"});
            }
          }
        }
      }
    }
    return out;
  }

  // best: {score, long, melds}
  function best(mask, j){
    if(mask===0) return {score:0, long:false, melds:[]};
    const key = mask*8+j;
    if(memo.has(key)) return memo.get(key);
    let i = 0; while(!((mask>>i)&1)) i++;
    // card i stays outside every meld
    let res = best(mask & ~(1<<i), j);
    for(const md of meldsWith(i, mask, j)){
      let sub = mask; for(const k of md.idx) sub &= ~(1<<k);
      const rest = best(sub, j-md.jUsed);
      const size = md.idx.length + md.jUsed;
      const score = size + rest.score;
      const long = rest.long || size>=4;
      if(score>res.score || (score===res.score && long && !res.long)){
        res = {score, long, melds:[md, ...rest.melds]};
      }
    }
    memo.set(key, res);
    return res;
  }

  const full = n>=31 ? 0 : (1<<n)-1;
  const r = best(full, jkCount);
  const melds = r.melds.map(md=>({cards:md.idx.map(k=>real[k]), jUsed:md.jUsed, type:md.type}));
  return {melds, jkrs, jkCount, score:r.score};
}

module.exports = { solveMelds };
