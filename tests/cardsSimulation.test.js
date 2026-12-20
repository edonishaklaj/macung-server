// Pika 07: 1,000+ automatic online rounds with 2, 3 and 4 players and many
// thousands of moves (draw from the deck or the discard pile, discard, double
// clicks, Joker throws, moves out of turn, surrender, the server's own auto
// move for an offline player, leaving, players joining for the next round).
// After every move all 106 cards are checked (helpers/cardCheck.js): each id
// once across hands + discard pile, + deck count = 106, no visual copy in the
// table picture (never counted twice), the same table on every screen, and
// the 14/15 hand sizes. Test players only (fake database).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, until, bySeat } = require("./helpers/harness");
const { checkCards, checkSizes } = require("./helpers/cardCheck");

const ROUNDS = Number(process.env.SIM_ROUNDS || 1000);
function rng(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let h;
test.before(async () => {
  h = harness({ RECONNECT_GRACE_MS: "5000", OFFLINE_TURN_MS: "150", TURN_TIMEOUT_MS: "60000" },
    { nodeArgs: ["--require", path.join(__dirname, "helpers", "anyHandWins.js")] });
  // Pika 48: a rematch needs the table's Maçung value; this test is about the
  // cards, so nobody runs out of chips here
  h.defaultBalance = 1e9;
  await h.start();
});
test.after(() => h.stop());

const stats = { rounds: 0, moves: 0, draws: 0, fromDiscard: 0, discards: 0, invalid: 0, auto: 0, surrenders: 0,
  leaves: 0, joins: 0, reshuffles: 0, checks: 0, refreshes: 0, multiRefresh: 0, deals: 0, kentShown: 0, byPlayers: { 2: 0, 3: 0, 4: 0 },
  lost: 0, doubled: 0, wrongSize: 0, sync: 0, visual: 0, other: 0, firstErrors: [] };

function record(errs, where) {
  stats.checks++;
  for (const e of errs) {
    if (/twice/.test(e)) stats.doubled++;
    else if (/counted/.test(e)) stats.lost++;
    else if (/cards, expected|on hand, server says/.test(e)) stats.wrongSize++;
    else if (/different table/.test(e)) stats.sync++;
    else if (/visual copy/.test(e)) stats.visual++;
    else stats.other++;
    if (stats.firstErrors.length < 10) stats.firstErrors.push(`${where}: ${e}`);
  }
}

async function session(id, rand, budget) {
  const n = 2 + (id % 3);
  let ps = await h.table(n, 1 + (id % 5));
  let out = 0;                                   // cards that left with a player this round
  const online = () => ps.filter((p) => p.s.connected);
  const view = () => online()[0];
  const cur = () => bySeat(ps, view().state.current);
  // wait until every screen has the newest table and its own hand, then check
  const settle = async (change, where) => {
    try { await until(() => change() && checkCards(ps, { out }).length === 0 && checkSizes(ps).length === 0, 4000); }
    catch { /* recorded below */ }
    const errs = [...checkCards(ps, { out }), ...checkSizes(ps)];
    record(errs, where);
    return errs.length === 0;
  };
  let played = 0;
  while (played < budget && ps.length >= 2) {
    const roundNum = view().state.roundNum;
    stats.byPlayers[view().state.players.length]++;
    const finishedSeen = new Map(ps.map((p) => [p, p.saw("gameFinished").length]));
    const roundOver = () => ps.every((p) => p.saw("gameFinished").length > finishedSeen.get(p));
    const turns = rand() < 0.08 ? 160 + Math.floor(rand() * 120) : Math.floor(rand() * 24);
    let ended = false, gameOver = false;
    await settle(() => true, `deal r${roundNum}`);
    // Pika 12: right after the deal: 2 → 29 + 77, 3 → 43 + 63, 4 → 57 + 49
    { const st = view().state; const n = st.players.length;
      if (st.discard.length === 0) { stats.deals++; if (st.deckCount !== 106 - (14 * n + 1)) record([`deal: deck ${st.deckCount} with ${n} players, expected ${106 - (14 * n + 1)}`], `deal r${roundNum}`); } }

    for (let t = 0; t < turns && !ended; t++) {
      const p = cur();
      const st = view().state;
      if (st.phase === "discard") {
        // a Joker throw (refused) or a move by someone else first, then the real discard
        const jk = p.hand.find((c) => c.isJoker);
        // (extra messages only when they go out at once: a test player that
        // waits for its message rate could send them late, when they are valid)
        if (jk && rand() < 0.2 && p.free() >= 3) { p.s.emit("discardCard", { code: p.code, cardId: jk.id }); stats.invalid++; }
        const o0 = ps.find((x) => x !== p);
        if (rand() < 0.05 && o0.free() >= 3) { const o = o0; o.s.emit("drawDeck", { code: o.code }); o.s.emit("discardCard", { code: o.code, cardId: o.hand[0]?.id }); stats.invalid += 2; }
        const cands = p.hand.filter((c) => !c.isJoker);
        const c = cands[Math.floor(rand() * cands.length)];
        p.s.emit("discardCard", { code: p.code, cardId: c.id });
        if (rand() < 0.1 && p.free() >= 2) { const c2 = cands.find((x) => x !== c); p.s.emit("discardCard", { code: p.code, cardId: c2.id }); stats.invalid++; }
        stats.moves++; stats.discards++;
        await settle(() => view().state.discard.at(-1)?.id === c.id && view().state.phase === "draw", `discard r${roundNum}`);
        continue;
      }
      // draw phase
      const x = rand();
      const mayGiveUp = !st.drawnSeats.includes(p.seat) && !st.surrendered.includes(p.seat);
      const active = st.players.length - st.surrendered.length;
      if (mayGiveUp && x < 0.06) {
        p.s.emit("surrender", { code: p.code });
        stats.moves++; stats.surrenders++;
        if (active === 2) { await until(roundOver).catch((e) => { throw new Error(`surrender end: ${e.message} ${JSON.stringify(view().state.surrendered)} n=${ps.length}`); }); ended = true; break; }
        await settle(() => view().state.surrendered.includes(p.seat) && view().state.current !== p.seat, `surrender r${roundNum}`);
        continue;
      }
      if (x >= 0.08 && x < 0.11) {
        // Pika 12: page refresh (Pika 11) of one player, sometimes of everybody at once
        const who = x < 0.1 ? [p] : ps.slice();
        await Promise.all(who.map((q) => q.refresh()));
        stats.refreshes += who.length; if (who.length > 1) stats.multiRefresh++;
        await settle(() => who.every((q) => q.state && q.hand.length >= 14), `refresh r${roundNum}`);
        continue;
      }
      if (x < 0.08 && ps.length > 2) {
        // the server plays for a player who lost the connection
        p.drop();
        const o = ps.find((q) => q !== p);
        await until(() => o.state.current !== p.seat, 4000);
        await p.back();
        stats.moves++; stats.auto++;
        await settle(() => p.hand.length === 14, `auto move r${roundNum}`);
        continue;
      }
      const deckBefore = st.deckCount;
      const fromDiscard = x < 0.4 && st.discard.length > 0;
      const burst = p.free() >= 3;
      p.s.emit(fromDiscard ? "drawDiscard" : "drawDeck", { code: p.code });
      if (rand() < 0.1 && burst) { p.s.emit("drawDeck", { code: p.code }); stats.invalid++; } // double click
      stats.moves++; stats.draws++;
      if (fromDiscard) stats.fromDiscard++;
      else if (deckBefore === 0) stats.reshuffles++;
      await settle(() => view().state.phase === "discard" && p.hand.length === 15, `draw r${roundNum}`);
    }

    // somebody leaves in the middle of the round (sometimes)
    if (!ended && rand() < 0.04) {
      const L = ps.find((q) => q !== cur());
      const watch = ps.find((q) => q !== L);
      const nLeft = watch.saw("playerLeft").length;
      const hand = L.hand.length;
      L.leave();
      ps = ps.filter((q) => q !== L);
      stats.leaves++;
      await until(() => watch.saw("playerLeft").length > nLeft);
      if (ps.length < 2) { gameOver = true; await until(() => watch.saw("gameEnded").length > 0); break; }
      if (roundOver()) ended = true;
      else {
        out += hand;
        await settle(() => watch.room.players.length === ps.length, `leave r${roundNum}`);
      }
    }
    if (!ended) {
      // the round ends: the current player closes with 15 cards
      if (view().state.phase === "draw") {
        const p = cur();
        p.s.emit("drawDeck", { code: p.code }); stats.moves++; stats.draws++;
        await settle(() => view().state.phase === "discard" && p.hand.length === 15, `last draw r${roundNum}`);
      }
      const w = cur();
      // Pika 12: Kent sent like the game does: the 14 cards kept, the 15th thrown
      // away → that card must not be shown in the winning melds
      const kentLocal = rand() < 0.5;
      const thrown = kentLocal ? w.hand.find((c) => !c.isJoker) : null;
      const localHand = kentLocal ? w.hand.filter((c) => c !== thrown) : undefined;
      const handIds = new Set(w.hand.map((c) => c.id));
      w.s.emit("finishGame", { code: w.code, type: kentLocal || rand() < 0.5 ? "kent" : "macung", localHand });
      await until(roundOver).catch((e) => { throw new Error(`finish: ${e.message} ${JSON.stringify({ hand: w.hand.length, phase: view().state.phase, cur: view().state.current, w: w.seat, rej: w.saw("finishRejected").length, ps: ps.map((p) => [p.seat, p.saw("gameFinished").length, p.s.connected]) })}`); });
      // the winner still holds 15 cards, the others 14
      record(checkCards(ps, { out }), `finish r${roundNum}`);
      if (w.hand.length !== 15) record([`winner has ${w.hand.length} cards, expected 15`], "finish");
      const shown = (w.saw("gameFinished").at(-1)?.data?.winnerHand) || [];
      const sErr = [];
      if (shown.some((c) => !handIds.has(c.id))) sErr.push("winning melds show a card the winner doesn't hold");
      if (new Set(shown.map((c) => c.id)).size !== shown.length) sErr.push("a card twice in the winning melds");
      if (kentLocal) { stats.kentShown++; if (shown.length !== 14 || shown.some((c) => c.id === thrown.id)) sErr.push(`Kent: the thrown card is shown in the winning melds (${shown.length} cards)`); }
      else if (shown.length !== 15) sErr.push(`winning hand shows ${shown.length} cards, expected 15`);
      record(sErr, `melds r${roundNum}`);
    }
    stats.rounds++; played++;
    if (gameOver) break;

    // a new player joins for the next round (sometimes)
    if (ps.length < 4 && rand() < 0.08) { ps.push(await h.join(ps[0].code)); stats.joins++; }
    out = 0;
    const r0 = view().state.roundNum;
    ps.forEach((p) => p.s.emit("newRound", { code: p.code }));
    await until(() => ps.every((p) => p.state && p.state.roundNum === r0 + 1 && p.hand.length >= 14), 5000);
  }
  ps.forEach((p) => p.s.disconnect());
}

test(`Pika 07: ${ROUNDS}+ rounds, every move checked: 106 cards, ids, 14/15, no visual copies, same table for all`, { timeout: Math.max(1800000, ROUNDS * 600) }, async () => {
  const rand = rng(7070);
  let id = 0;
  while (stats.rounds < ROUNDS) {
    const batch = [];
    for (let i = 0; i < 9; i++) batch.push(session(id++, rng(Math.floor(rand() * 1e9)), 12));
    await Promise.all(batch);
  }
  const report = [
    `Raunde të simuluara: ${stats.rounds} (2 lojtarë: ${stats.byPlayers[2]}, 3: ${stats.byPlayers[3]}, 4: ${stats.byPlayers[4]})`,
    `Lëvizje të testuara: ${stats.moves} (marrje ${stats.draws}, nga hedhjet ${stats.fromDiscard}, hedhje ${stats.discards}, lëvizje automatike ${stats.auto}, dorëzime ${stats.surrenders})`,
    `Veprime të pavlefshme të provuara (Joker, jashtë radhës, klikim i dyfishtë): ${stats.invalid}`,
    `Ripërzierje të pakos: ${stats.reshuffles}; largime: ${stats.leaves}; hyrje nga pritja: ${stats.joins}`,
    `Kontrolle të plota të 106 kartave: ${stats.checks}; shpërndarje të kontrolluara (29/77, 43/63, 57/49): ${stats.deals}`,
    `Rifreskime faqeje (Pika 11): ${stats.refreshes} (të gjithë njëkohësisht: ${stats.multiRefresh}); Kënt me kartën e hedhur jashtë kombinimeve: ${stats.kentShown}`,
    `Karta të humbura: ${stats.lost}; karta të dyfishuara: ${stats.doubled}; numër i gabuar në dorë: ${stats.wrongSize}; gabime sinkronizimi: ${stats.sync}; kopje vizuale: ${stats.visual}; të tjera: ${stats.other}`,
  ];
  if (process.env.SIM_REPORT) require("fs").writeFileSync(process.env.SIM_REPORT, report.join("\n") + "\n");
  console.log(report.join("\n"));
  assert.deepEqual(stats.firstErrors, []);
  assert.ok(stats.rounds >= ROUNDS);
  assert.ok(stats.refreshes > 0 && stats.multiRefresh > 0 && stats.deals > 0 && stats.kentShown > 0);
  assert.ok(stats.reshuffles > 0 && stats.auto > 0 && stats.leaves > 0 && stats.joins > 0 && stats.fromDiscard > 0);
  for (const k of [2, 3, 4]) assert.ok(stats.byPlayers[k] > 100);
});
