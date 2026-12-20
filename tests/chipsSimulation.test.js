// Pika 06: 1,000+ automatic online rounds against the real server, with test
// accounts in a fake database (no real balance is ever touched). Every round
// is checked against an independent model of the payment rules that already
// exist (nothing new is invented here):
//  - an active loser pays the table value (Kent / Maçung) at the round end,
//    at most what the account has (debit_online_chips never goes below 0);
//  - a player who surrendered paid the table's surrender fee at that moment;
//  - a player who left mid-round pays like a loser (B6); if nobody closed
//    with Kent/Maçung (everyone else surrendered/left) that is the Kent value;
//  - a surrendered player who left still loses the fee to the winner (A36);
//  - the winner's account gets exactly what was really taken. (Guests can no
//    longer sit at an online table, so the "to guest" column stays 0.)
// Per round: every account balance must equal the model, the sum of all
// accounts must change by exactly what went to guest winners (unexplained
// difference 0), the stats are written once per account, and the amounts sent
// in gameFinished / paymentsSettled match.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, until, bySeat } = require("./helpers/harness");

const TABLES = {
  1: { surrender: 50, kent: 100, macung: 200 },
  2: { surrender: 100, kent: 200, macung: 400 },
  3: { surrender: 200, kent: 500, macung: 1000 },
  4: { surrender: 500, kent: 1000, macung: 2000 },
  5: { surrender: 1000, kent: 2000, macung: 4000 },
};
const ROUNDS = Number(process.env.SIM_ROUNDS || 1000);

// Small seeded random generator → the same run every time
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rand, a) => a[Math.floor(rand() * a.length)];
const nextSeat = (cur, seats) => { for (let i = 1; i <= 4; i++) { const s = (cur + 4 - i) % 4; if (seats.has(s)) return s; } return cur; };

let h;
const seenGames = new Set();
test.before(async () => {
  h = harness({ REMATCH_MS: "1500", GAME_HISTORY: "1" }, { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
  await h.start();
});
test.after(() => h.stop());

// One room played for several rounds. Returns the rows for the summary.
async function session(id, rand, budget) {
  const tableId = 1 + (id % 5);
  const n = 2 + (Math.floor(id / 5) % 3);
  const T = TABLES[tableId];
  // Mix of accounts and guests; some accounts start low or empty
  const guests = [];
  const balances = [];
  for (let i = 0; i < n; i++) {
    // online play needs a checked account now (no guests at a table); the
    // draw is kept so the seeded rounds stay the same
    rand();
    balances.push(rand() < 0.3 ? pick(rand, [0, 10, 30, 60, 150, 250, 999]) : 10000);
  }
  if (guests.length === n) guests.pop();
  let ps = await h.table(n, tableId, { guests, balances });
  const uid = (p) => (p.guest ? null : h.ids["t-" + p.name]);
  const bal = {}; // model balances (accounts)
  ps.forEach((p) => { if (!p.guest) bal[uid(p)] = h.balances[uid(p)]; });
  const rows = [];
  let played = 0;

  while (played < budget && ps.length >= 2) {
    const viewer = ps[0];
    const st = viewer.state;
    const roundNum = st.roundNum;
    const dealer = bySeat(ps, st.current);
    assert.equal(st.phase, "discard", "a round starts with the dealer's discard");
    const sum = () => Object.keys(bal).reduce((a, u) => a + h.balances[u], 0);
    const totalBefore = sum();
    const rpcFrom = h.rpc.length;
    const finishedBefore = (p) => p.saw("gameFinished").length;
    const fb = new Map(ps.map((p) => [p, finishedBefore(p)]));
    const sb = new Map(ps.map((p) => [p, p.saw("paymentsSettled").length]));
    const surrendered = [];  // players
    const leavers = [];      // left without surrendering
    const surrLeft = [];     // surrendered, then left
    const fees = new Map();  // uid → fee really taken
    let winner = null, kind = null, ended = false, gameOver = false;
    const all = [...ps];     // everyone at the start of the round
    const active = () => new Set(ps.filter((p) => !surrendered.includes(p)).map((p) => p.seat));
    const curP = () => bySeat(ps, ps[0].state.current);
    const look = () => ps[0];

    const plan = rand();
    if (plan < 0.15) {
      // the dealer closes at once with the 15 dealt cards
      winner = dealer; kind = rand() < 0.5 ? "kent" : "macung";
    } else {
      // dealer discards; then 0..all others surrender in turn; maybe someone leaves
      const c = dealer.hand.find((x) => !x.isJoker);
      dealer.s.emit("discardCard", { code: dealer.code, cardId: c.id });
      await until(() => look().state.phase === "draw" && look().state.current !== dealer.seat);
      const others = ps.length - 1;
      const k = Math.min(others, Math.floor(rand() * (others + 1.4)));
      for (let i = 0; i < k && !ended; i++) {
        const p = curP();
        if (p === dealer) break;
        const n0 = look().saw("playerSurrendered").length;
        p.s.emit("surrender", { code: p.code });
        if (!p.guest) {
          const taken = Math.min(bal[uid(p)], T.surrender);
          bal[uid(p)] -= taken; fees.set(uid(p), taken);
        }
        surrendered.push(p);
        await until(() => look().saw("playerSurrendered").length > n0);
        if (active().size === 1) { ended = true; winner = bySeat(ps, [...active()][0]); kind = "surrender"; break; }
        await until(() => look().state.current !== p.seat);
      }
      // a leave in the middle of the round (sometimes)
      if (!ended && rand() < 0.12) {
        const cands = ps.filter((p) => p !== curP());
        const L = pick(rand, cands);
        const nLeft = (ps.find((p) => p !== L)).saw("playerLeft").length;
        const watcher = ps.find((p) => p !== L);
        L.leave();
        ps = ps.filter((p) => p !== L);
        if (surrendered.includes(L)) surrLeft.push(L); else leavers.push(L);
        await until(() => watcher.saw("playerLeft").length > nLeft);
        const act = new Set(ps.filter((p) => !surrendered.includes(p)).map((p) => p.seat));
        if (ps.length < 2) {
          // the last player stays: wins what the leaver pays (B6) / the fees (A36)
          ended = true; gameOver = true; winner = ps[0]; kind = "surrender";
        } else if (act.size === 1) {
          ended = true; winner = bySeat(ps, [...act][0]); kind = "surrender";
        }
      }
      if (!ended) {
        winner = curP(); kind = rand() < 0.5 ? "kent" : "macung";
        winner.s.emit("drawDeck", { code: winner.code });
        await until(() => winner.state.phase === "discard" && winner.state.current === winner.seat && winner.hand.length === 15);
      }
    }
    if (!ended || kind !== "surrender") {
      winner.s.emit("finishGame", { code: winner.code, type: kind });
    }
    const someoneSeesEnd = () => gameOver
      ? winner.saw("gameEnded").length > 0
      : ps.every((p) => finishedBefore(p) > fb.get(p));
    await until(someoneSeesEnd);

    // ── the model ──
    const val = kind === "surrender" ? 0 : T[kind];
    const leaverVal = kind === "surrender" ? T.kent : val;
    const takenBy = new Map(); // uid → taken at the round end
    const pays = (p, amount) => {
      if (p.guest || !(amount > 0)) return 0;
      const t = Math.min(bal[uid(p)], amount);
      bal[uid(p)] -= t; takenBy.set(uid(p), t); return t;
    };
    let won = 0;
    fees.forEach((t) => (won += t));
    ps.forEach((p) => { if (p !== winner && !surrendered.includes(p)) won += pays(p, val); });
    leavers.forEach((p) => (won += pays(p, leaverVal)));
    let toGuest = 0;
    if (winner.guest) toGuest = won; else bal[uid(winner)] += won;

    // balances in the database = model
    await until(() => Object.keys(bal).every((u) => h.balances[u] === bal[u]), 5000).catch(() => {});
    for (const u of Object.keys(bal)) assert.equal(h.balances[u], bal[u], `balance of ${u} in round ${roundNum} (table ${tableId}, ${kind})`);
    const diff = (totalBefore - sum()) - toGuest;
    assert.equal(diff, 0, "no chips created or lost");
    Object.values(h.balances).forEach((b) => assert.ok(b >= 0, "never negative"));

    // stats: once per account that played the round (winner, losers, leavers, surrendered who left)
    // (several rooms play at once: only this room's accounts are looked at)
    const mine = new Set(Object.keys(bal));
    const statsCalls = () => h.rpc.slice(rpcFrom).filter((x) => x.fn === "record_online_round" && mine.has(x.body.p_user));
    await until(() => statsCalls().length >= all.filter((p) => !p.guest).length, 3000).catch(() => {});
    const recs = statsCalls();
    const expected = all.filter((p) => !p.guest).map((p) => {
      if (p === winner) return { u: uid(p), won: true, amt: won };
      const amt = fees.has(uid(p)) ? fees.get(uid(p)) : (takenBy.get(uid(p)) || 0);
      return { u: uid(p), won: false, amt };
    });
    assert.equal(recs.length, expected.length, `stats written once per account (round ${roundNum}, ${kind}, surrendered+left: ${surrLeft.length}, left: ${leavers.length})`);
    for (const e of expected) {
      const r = recs.filter((x) => x.body.p_user === e.u);
      assert.equal(r.length, 1, "one stats entry per account");
      assert.equal(r[0].body.p_won, e.won);
      assert.equal(r[0].body.p_amount, e.amt, "stats amount = chips that really moved");
    }

    // Pika 53: the round is in each account's history once, with the same real amounts
    const histCalls = () => h.rpc.slice(rpcFrom).filter((x) => x.fn === "macung_record_game" && x.body.p_rows.some((row) => mine.has(row.user_id)));
    await until(() => histCalls().length >= 1, 3000).catch(() => {});
    const hc = histCalls();
    assert.equal(hc.length, 1, `history saved once (round ${roundNum}, ${kind})`);
    const hb = hc[0].body;
    assert.ok(!seenGames.has(hb.p_game_id), "every round has its own game id (rematch = new game)");
    seenGames.add(hb.p_game_id);
    assert.equal(hb.p_table_id, tableId);
    assert.equal(hb.p_win_type, kind);
    assert.equal(hb.p_player_count, all.length, "everyone dealt into the round is counted");
    assert.equal(hb.p_rows.length, expected.length, "one history row per account");
    for (const e of expected) {
      const row = hb.p_rows.find((x) => x.user_id === e.u);
      assert.ok(row, "account has a history row");
      assert.equal(row.chips_delta, e.won ? e.amt : 0 - e.amt || 0, "history chips = balance change");
      const p = all.find((q) => uid(q) === e.u);
      const exp = e.won ? "win" : surrLeft.includes(p) || surrendered.includes(p) ? "surrender" : leavers.includes(p) ? "left" : "loss";
      assert.equal(row.outcome, exp, "history outcome");
    }
    assert.equal(hb.p_details.participants.reduce((a, x) => a + x.delta, 0), 0, "history amounts add up (no chips from nothing)");
    if (kind === "surrender") assert.equal(hb.p_details.winning_cards.length, 0);
    else assert.equal(hb.p_details.winning_cards.length, 15, "winner's shown cards");
    assert.ok(hb.p_details.participants.every((x) => !("userId" in x) && !("user_id" in x)), "no account ids of others in details");

    // what the screens were told
    if (!gameOver) {
      const gf = ps[0].saw("gameFinished").at(-1).data;
      assert.equal(gf.roundNum, roundNum);
      assert.equal(gf.payments[winner.seat] > 0 || gf.payments[winner.seat] === 0, true);
      // table amounts: losers val, surrendered fee, leavers leaverVal; winner = their sum
      let gain = 0;
      for (const p of all) {
        if (p === winner || surrLeft.includes(p)) continue;
        const exp = surrendered.includes(p) ? -T.surrender : leavers.includes(p) ? -leaverVal : -val;
        assert.equal(gf.payments[p.seat], exp, "table amount of each loser");
        gain -= exp;
      }
      gain += surrLeft.length * T.surrender;
      assert.equal(gf.payments[winner.seat], gain, "winner's table amount");
      const accountMoved = all.some((p) => !p.guest);
      if (accountMoved) {
        await until(() => ps[0].saw("paymentsSettled").length > sb.get(ps[0]), 3000);
        const real = ps[0].saw("paymentsSettled").at(-1).data;
        assert.equal(real.roundNum, roundNum);
        assert.equal(real.payments[winner.seat], won, "winner really got");
        for (const p of ps) {
          if (p === winner || p.guest) continue;
          const amt = fees.has(uid(p)) ? fees.get(uid(p)) : (takenBy.get(uid(p)) || 0);
          assert.equal(real.payments[p.seat], -amt || 0, "loser really paid");
        }
      }
      assert.equal(ps.every((p) => p.saw("paymentsSettled").length <= sb.get(p) + 1), true, "settled once");
    }

    const label = kind === "surrender"
      ? (surrendered.length || surrLeft.length ? "Të tjerët u dorëzuan" : "Të tjerët dolën")
      : (kind === "kent" ? "Kënt" : "Maçung") + (surrendered.length ? ` + ${surrendered.length} dorëzim` : "");
    const extra = (leavers.length && label !== "Të tjerët dolën" ? " + largim" : "") + (surrLeft.length ? " + dorëzim e largim" : "");
    rows.push({ tableId, n: all.length, type: label + extra, val, fee: T.surrender, leaverVal, won, diff,
      guests: all.filter((p) => p.guest).length, toGuest, low: all.some((p) => !p.guest && bal[uid(p)] < T.macung) });
    played++;
    if (gameOver) break;

    // next round: everyone votes. Pika 48: only who has the table's Maçung
    // value may play on; the others leave the table when the time is over
    const r0 = ps[0].state.roundNum;
    const hands0 = new Map(ps.map((p) => [p, p.saw("yourHand").length]));
    const can = ps.filter((p) => h.balances[uid(p)] >= T.macung);
    const answers = await Promise.all(ps.map((p) => p.emit("newRound", { code: p.code })));
    ps.forEach((p, i) => assert.equal(!!answers[i].ok, can.includes(p), `rematch answer for balance ${h.balances[uid(p)]}`));
    if (can.length < ps.length) {
      const out = ps.filter((p) => !can.includes(p));
      await until(() => out.every((p) => p.saw("gameEnded").length > 0), 6000);
      ps.filter((p) => !can.includes(p)).forEach((p) => p.s.disconnect());
      ps = can;
      if (ps.length < 2) {
        if (ps.length === 1) await until(() => ps[0].saw("rematchAlone").length === 1, 6000);
        break;
      }
    }
    // the new hand has arrived (gameUpdate comes before yourHand), so nobody
    // plays a card of the old hand
    await until(() => ps.every((p) => p.state.roundNum === r0 + 1 && p.state.phase === "discard" &&
      p.saw("yourHand").length > hands0.get(p) && p.hand.length === (p.seat === p.state.current ? 15 : 14)), 6000);
  }
  ps.forEach((p) => p.s.disconnect());
  return rows;
}

test(`Pika 06: ${ROUNDS}+ automatic rounds on all 5 tables — model = database, 0 unexplained chips`, { timeout: 900000 }, async () => {
  const rand = rng(6060);
  const rows = [];
  let id = 0;
  // 6 rooms at a time, 15 rounds each at most (a leave may end a room early)
  while (rows.length < ROUNDS) {
    const batch = [];
    for (let i = 0; i < 6; i++) batch.push(session(id++, rng(Math.floor(rand() * 1e9)), 15));
    for (const r of await Promise.all(batch)) rows.push(...r);
  }
  assert.ok(rows.length >= ROUNDS);
  assert.equal(rows.reduce((a, r) => a + Math.abs(r.diff), 0), 0);
  // all 5 tables, 2–4 players, Kent and Maçung, surrenders and leaves were played
  for (const t of [1, 2, 3, 4, 5]) for (const n of [2, 3, 4]) {
    assert.ok(rows.some((r) => r.tableId === t && r.n === n && r.type.startsWith("Kënt")), `T${t} ${n}p Kënt`);
    assert.ok(rows.some((r) => r.tableId === t && r.n === n && r.type.startsWith("Maçung")), `T${t} ${n}p Maçung`);
  }
  assert.ok(rows.some((r) => r.type.includes("largim")));
  assert.ok(rows.some((r) => r.type.includes("dorëzim e largim")));
  assert.ok(rows.some((r) => r.type.startsWith("Të tjerët")));
  assert.ok(rows.every((r) => r.guests === 0) && rows.some((r) => r.low));

  // Summary (written to a file for the report)
  const key = (r) => `${r.tableId}|${r.n}|${r.type}`;
  const agg = new Map();
  for (const r of rows) {
    const a = agg.get(key(r)) || { ...r, rounds: 0, diffSum: 0 };
    a.rounds++; a.diffSum += Math.abs(r.diff);
    agg.set(key(r), a);
  }
  const fmt = (c) => "◆" + (c / 100).toFixed(2);
  const lines = ["| Tavolina | Lojtarë | Lloji i fitores | Pagesa e secilit (tavolina) | Fitimi i fituesit (me bilanc të plotë) | Raunde | Diferenca e pashpjeguar |", "|---|---|---|---|---|---|---|"];
  [...agg.values()].sort((a, b) => a.tableId - b.tableId || a.n - b.n || a.type.localeCompare(b.type)).forEach((a) => {
    const pay = a.type.startsWith("Të tjerët") ? `dorëzim ${fmt(a.fee)} / largim ${fmt(a.leaverVal)}` : `${fmt(a.val)} (dorëzim ${fmt(a.fee)}, largim ${fmt(a.leaverVal)})`;
    const s = (a.type.match(/(\d) dorëzim/) || [0, 0])[1] * 1;
    const gain = a.type.startsWith("Të tjerët") ? "dorëzimet + largimet" : fmt((a.n - 1 - s) * a.val + s * a.fee);
    lines.push(`| ${a.tableId} | ${a.n} | ${a.type} | ${pay} | ${gain} | ${a.rounds} | ${a.diffSum} |`);
  });
  lines.push("", `Gjithsej raunde: ${rows.length}. Raunde me mysafirë: ${rows.filter((r) => r.guests).length}. Chips te fitues mysafir (rregull ekzistues): ${fmt(rows.reduce((a, r) => a + r.toGuest, 0))}. Diferenca e pashpjeguar gjithsej: ${rows.reduce((a, r) => a + Math.abs(r.diff), 0)}.`);
  if (process.env.SIM_REPORT) require("fs").writeFileSync(process.env.SIM_REPORT, lines.join("\n") + "\n");
});
