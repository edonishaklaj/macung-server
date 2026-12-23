// Safe shutdown (shutdown.js): the real server is stopped in every phase of a
// payment, with a slow or failing fake database, then started again.
// SIGTERM = deploy/restart: everything already started is saved.
// SIGKILL = killed at once: nothing can be saved; the tests fix what is lost.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { harness, wait, until, cur, move } = require("./helpers/harness");

const ANY = ["--require", path.join(__dirname, "helpers", "anyHandWins.js")];
const base = { GAME_HISTORY: "1", CHIPS_RETRY_MS: "50,100,200", RECONNECT_GRACE_MS: "400", OFFLINE_TURN_MS: "60000" };
const MODES = { "old functions": {}, "CHIPS_IDEMPOTENT=1": { CHIPS_IDEMPOTENT: "1" } };

async function withServer(env, fn) {
  const h = harness({ ...base, ...env }, { nodeArgs: ANY });
  await h.start();
  try { await fn(h); } finally { h.stop(); }
}
const kind = (b) => String(b.p_op || "").split("-")[2];
const saved = (h, fn) => h.rpc.filter((x) => x.fn === fn && !x.failed && !x.replayed);
const cats = (h, cat) => h.reports().filter((r) => r.cat === cat);
const once = (fn) => fn.replace(/_once$/, "");

// Table 1 (surrender 50, Kent 100), 4 accounts: one surrenders, one leaves,
// one wins with Kent, the dealer loses → the winner gets 50 + 100 + 100.
async function upToWin(h) {
  const ps = await h.table(4, 1);
  const dealer = cur(ps);
  await move(ps);
  const quitter = cur(ps, dealer);
  quitter.s.emit("surrender", { code: quitter.code });
  await until(() => dealer.saw("playerSurrendered").length === 1 && cur(ps, dealer) !== quitter);
  const leaver = cur(ps, dealer);
  leaver.leave();
  await until(() => dealer.saw("playerLeft").length === 1 && cur(ps, dealer) !== leaver);
  const winner = cur(ps, dealer);
  winner.s.emit("drawDeck", { code: winner.code });
  await until(() => winner.state.phase === "discard");
  return { ps, dealer, quitter, leaver, winner, win: () => winner.s.emit("finishGame", { code: winner.code, type: "kent" }) };
}
// Stops the server when the database has received the first call of this phase
function stopAt(h, match, signal, how = { delay: 500 }) {
  let hit = false;
  h.hook = (fn, b) => {
    if (!match(once(fn), b)) return null;
    if (!hit) { hit = true; setImmediate(() => h.server.kill(signal)); }
    return how;
  };
}
const debitOf = (n) => { let i = 0; return (fn) => fn === "debit_online_chips" && ++i === n; };
const PHASES = {
  "surrender fee still being saved": null, // its delay starts before the round ends
  "losers being charged": debitOf,
  "winner being paid": () => (fn) => fn === "apply_online_chips",
  "stats being saved": () => (fn) => fn === "record_online_round",
  "history being saved": () => (fn) => fn === "macung_record_game",
};

function allSaved(h, g, before) {
  assert.equal(h.total(), before, "no chips lost or created");
  assert.equal(h.balanceOf(g.winner), 10250);
  assert.equal(h.balanceOf(g.quitter), 9950);
  assert.equal(h.balanceOf(g.dealer), 9900);
  assert.equal(h.balanceOf(g.leaver), 9900);
  assert.equal(saved(h, "debit_online_chips").length, 3);
  assert.equal(saved(h, "apply_online_chips").length, 1);
  assert.equal(saved(h, "record_online_round").length, 4);
  assert.equal(saved(h, "macung_record_game").length, 1);
  assert.equal(cats(h, "shutdown.unfinished").length, 0);
}

test("SIGTERM", { concurrency: 4 }, async (t) => {
  const jobs = [];
  const add = (name, fn) => jobs.push(t.test(name, fn));

  for (const [mode, env] of Object.entries(MODES)) for (const [phase, make] of Object.entries(PHASES)) {
    add(`${phase}, slow database (${mode}): everything is saved once, then it exits`, () => withServer(env, async (h) => {
      let g;
      if (make) {
        g = await upToWin(h);
        // the surrender fee was debit 1 and is saved: the next debit is a loser
        stopAt(h, make(1), "SIGTERM");
      } else {
        h.hook = (fn) => (once(fn) === "debit_online_chips" ? { delay: 1500 } : null);
        g = await upToWin(h);
        assert.equal(saved(h, "debit_online_chips").length, 0, "the fee is not saved yet");
      }
      g.win();
      if (!make) { await until(() => g.winner.saw("gameFinished").length); h.server.kill("SIGTERM"); }
      assert.deepEqual(await h.exited, { code: 0, signal: null });
      allSaved(h, g, 40000);
      assert.equal(g.winner.saw("paymentsSettled").at(-1).data.payments[g.winner.seat], 250, "the players still get the confirmed amounts");
    }));
  }

  for (const [name, how] of [["answers 503 without saving", { status: 503 }], ["saves, then the answer is lost", { drop: true }]]) {
    add(`the database ${name} during the shutdown (CHIPS_IDEMPOTENT=1): retried, each step saved once`, () => withServer({ CHIPS_IDEMPOTENT: "1" }, async (h) => {
      const g = await upToWin(h);
      const seen = new Set();
      let killed = false;
      h.hook = (fn, b) => {
        if (!killed) { killed = true; h.server.kill("SIGTERM"); }
        const key = b.p_op || fn;
        if (seen.has(key)) return null;
        seen.add(key);
        return { delay: 100, ...how };
      };
      g.win();
      assert.equal((await h.exited).code, 0);
      assert.equal(h.total(), 40000);
      assert.equal(h.balanceOf(g.winner), 10250);
      assert.equal(saved(h, "apply_online_chips").length, 1);
      assert.equal(saved(h, "record_online_round").length, 4);
      assert.equal(cats(h, "chips.unknown").length, 0);
    }));
  }

  add("the database hangs: it exits at the limit and reports the open step; nothing is sent twice", () => withServer({ SHUTDOWN_MS: "700" }, async (h) => {
    const g = await upToWin(h);
    stopAt(h, (fn) => fn === "apply_online_chips", "SIGTERM", { delay: 5000 });
    const t0 = Date.now();
    g.win();
    assert.equal((await h.exited).code, 1);
    assert.ok(Date.now() - t0 < 4500);
    const left = cats(h, "shutdown.unfinished");
    assert.deepEqual(left.map((r) => r.kind).sort(), ["credit", "round"]);
    const credit = left.find((r) => r.kind === "credit");
    assert.equal(credit.level, "CRITICAL");
    assert.equal(credit.due, 250);
    assert.match(credit.op, /^[0-9a-f]{12}-1-w-\d$/);
    assert.equal(saved(h, "apply_online_chips").length, 0, "sent once and still open");
  }));

  // ── a round cancelled by the shutdown: the surrender fee goes back ──────
  const refunds = (h) => saved(h, "apply_online_chips");
  const nothingRecorded = (h) => {
    assert.equal(saved(h, "record_online_round").length, 0, "no stats");
    assert.equal(saved(h, "macung_record_game").length, 0, "no history");
  };
  for (const [mode, env] of Object.entries(MODES)) {
    // two of four surrender (one of them then leaves), one leaves without surrendering
    const cancelled = async (h) => {
      const ps = await h.table(4, 1);
      const dealer = cur(ps);
      await move(ps);
      const out = [];
      for (let i = 0; i < 2; i++) {
        const p = cur(ps, dealer);
        p.s.emit("surrender", { code: p.code });
        await until(() => dealer.saw("playerSurrendered").length === i + 1 && cur(ps, dealer) !== p);
        out.push(p);
      }
      return { ps, dealer, out };
    };
    add(`cancelled round (${mode}): both saved fees go back once, nobody else pays, the players are told`, () => withServer(env, async (h) => {
      const { ps, dealer, out } = await cancelled(h);
      await until(() => saved(h, "debit_online_chips").length === 2 && out.every((p) => p.saw("balanceUpdate").length === 1));
      out[0].leave();
      await until(() => dealer.saw("playerLeft").length === 1);
      assert.equal(h.total(), 39900);
      h.server.kill("SIGTERM"); h.server.kill("SIGTERM");
      assert.equal((await h.exited).code, 0);
      assert.equal(h.total(), 40000);
      ps.forEach((p) => assert.equal(h.balanceOf(p), 10000));
      assert.equal(refunds(h).length, 2);
      if (env.CHIPS_IDEMPOTENT) assert.deepEqual(refunds(h).map((x) => x.body.p_op.replace(/^[0-9a-f]{12}/, "R")).sort(), out.map((p) => `R-1-r-${p.seat}`).sort());
      nothingRecorded(h);
      assert.equal(out[1].saw("balanceUpdate").at(-1).data.balance, 10000, "the player sees the returned balance");
      ps.filter((p) => p !== out[0]).forEach((p) => {
        assert.equal(p.saw("gameEnded").length, 1); assert.match(p.saw("gameEnded")[0].data.message, /raundi u anulua/);
      });
      const rs = cats(h, "shutdown.round");
      assert.equal(rs.length, 2); assert.ok(rs.every((r) => r.level === "WARNING" && r.amount === 50));
      // a new server returns nothing again
      await h.boot(); await wait(200);
      assert.equal(refunds(h).length, 2); assert.equal(h.total(), 40000);
    }));

    add(`cancelled round (${mode}): fees still being saved are waited for, then returned`, () => withServer(env, async (h) => {
      h.hook = (fn) => (once(fn) === "debit_online_chips" ? { delay: 900 } : null);
      await cancelled(h);
      assert.equal(saved(h, "debit_online_chips").length, 0);
      h.server.kill("SIGTERM");
      assert.equal((await h.exited).code, 0);
      assert.equal(saved(h, "debit_online_chips").length, 2);
      assert.equal(refunds(h).length, 2);
      assert.equal(h.total(), 40000);
      nothingRecorded(h);
    }));

    add(`cancelled round (${mode}): only what was really taken goes back (30 of 50; an account with 0)`, () => withServer(env, async (h) => {
      const ps = await h.table(3, 1);
      await move(ps);
      const p = cur(ps);
      h.balances[h.ids["t-" + p.name]] = 30;
      p.s.emit("surrender", { code: p.code });
      const other = ps.find((x) => x !== p);
      await until(() => p.saw("balanceUpdate").length === 1 && cur(ps, other) !== p);
      const q = cur(ps, other);
      const zero = await h.table(3, 1);
      await move(zero);
      const z = cur(zero);
      h.balances[h.ids["t-" + z.name]] = 0;
      z.s.emit("surrender", { code: z.code });
      await until(() => z.saw("balanceUpdate").length === 1);
      h.server.kill("SIGTERM");
      assert.equal((await h.exited).code, 0);
      assert.equal(h.balanceOf(p), 30); assert.equal(h.balanceOf(z), 0); assert.equal(h.balanceOf(q), 10000);
      assert.deepEqual(refunds(h).map((x) => x.body.p_delta), [30]);
    }));
  }

  add("cancelled round, the fee's answer is lost (old functions): UNKNOWN → nothing goes back, CRITICAL", () => withServer({}, async (h) => {
    const ps = await h.table(3, 1);
    await move(ps);
    const p = cur(ps);
    stopAt(h, (fn) => fn === "debit_online_chips", "SIGTERM", { delay: 200, drop: true });
    p.s.emit("surrender", { code: p.code });
    assert.equal((await h.exited).code, 0);
    assert.equal(refunds(h).length, 0);
    const [r, ...more] = cats(h, "shutdown.round");
    assert.equal(more.length, 0); assert.equal(r.level, "CRITICAL"); assert.equal(r.result, "unknown");
    assert.equal(r.requested, 50); assert.match(r.op, /-1-s-\d$/);
  }));

  add("cancelled round, the fee was refused: nothing was taken, nothing goes back", () => withServer({}, async (h) => {
    const ps = await h.table(3, 1);
    await move(ps);
    const p = cur(ps);
    stopAt(h, (fn) => fn === "debit_online_chips", "SIGTERM", { delay: 100, status: 403 });
    p.s.emit("surrender", { code: p.code });
    assert.equal((await h.exited).code, 0);
    assert.equal(refunds(h).length, 0); assert.equal(h.total(), 30000);
  }));

  add("the answer to the refund is lost: old functions → sent once, CRITICAL; CHIPS_IDEMPOTENT=1 → retried, saved once", async () => {
    for (const env of Object.values(MODES)) await withServer(env, async (h) => {
      const ps = await h.table(3, 1);
      await move(ps);
      const p = cur(ps);
      p.s.emit("surrender", { code: p.code });
      await until(() => p.saw("balanceUpdate").length === 1);
      let n = 0;
      h.hook = (fn) => (once(fn) === "apply_online_chips" && n++ === 0 ? { drop: true } : null);
      h.server.kill("SIGTERM");
      assert.equal((await h.exited).code, 0);
      assert.equal(h.total(), 30000);
      assert.equal(refunds(h).length, 1);
      const [r] = cats(h, "shutdown.round");
      assert.equal(r.level, env.CHIPS_IDEMPOTENT ? "WARNING" : "CRITICAL");
      assert.match(r.op, /-1-r-\d$/);
      if (!env.CHIPS_IDEMPOTENT) assert.equal(n, 1, "never sent twice");
    });
  });

  add("the refund doesn't finish in time: reported with its op, exit 1", () => withServer({ SHUTDOWN_MS: "500" }, async (h) => {
    const ps = await h.table(3, 1);
    await move(ps);
    const p = cur(ps);
    p.s.emit("surrender", { code: p.code });
    await until(() => p.saw("balanceUpdate").length === 1);
    h.hook = (fn) => (fn === "apply_online_chips" ? { delay: 4000 } : null);
    h.server.kill("SIGTERM");
    assert.equal((await h.exited).code, 1);
    assert.match(cats(h, "shutdown.unfinished").find((r) => r.kind === "refund").op, /-1-r-\d$/);
  }));

  add("while closing, other tables pay nothing: win, surrender, exit, lost connection and new tables do nothing", () => withServer({}, async (h) => {
    const g = await upToWin(h);
    const other = await h.table(3, 1);          // dealer's turn: could win
    const third = await h.table(3, 1);          // next player could surrender
    await move(third);
    const drop = await h.table(2, 1);           // loses the connection before the stop
    drop[1].drop();
    await until(() => drop[0].saw("playerOffline").length === 1);
    stopAt(h, (fn) => fn === "apply_online_chips", "SIGTERM", { delay: 1200 });
    g.win();
    await until(() => h.logs.some((l) => l.startsWith("Shutdown (SIGTERM)")));
    h.server.kill("SIGTERM");                   // a second signal changes nothing
    const d = cur(other), s = cur(third);
    d.s.emit("finishGame", { code: d.code, type: "kent" });
    s.s.emit("surrender", { code: s.code });
    other.find((p) => p !== d).leave();
    third.find((p) => p !== s).drop();
    assert.equal((await g.dealer.emit("createRoom", { playerName: "X", tableId: 1, accessToken: g.dealer.session() })).code, "SERVER_RESTART");
    assert.equal((await h.exited).code, 0);
    allSaved(h, g, 40000 + 80000);
    assert.equal(cats(h, "shutdown.round").length, 3);
    assert.ok(cats(h, "shutdown.round").every((r) => r.level === "WARNING"));
  }));

  add("nothing to save: it exits at once", () => withServer({}, async (h) => {
    await h.table(2, 1);
    const t0 = Date.now();
    h.server.kill("SIGTERM");
    assert.equal((await h.exited).code, 0);
    assert.ok(Date.now() - t0 < 3000);
  }));

  add("three restarts during payments, then normal play: every round is paid once, operation ids never repeat", () => withServer({ CHIPS_IDEMPOTENT: "1" }, async (h) => {
    let total = 0;
    for (let i = 0; i < 3; i++) {
      const g = await upToWin(h);
      stopAt(h, debitOf(1), "SIGTERM", { delay: 300 });
      g.win();
      assert.equal((await h.exited).code, 0);
      h.hook = null;
      total += 40000;
      assert.equal(h.total(), total);
      await h.boot();
      const rejoin = await (async () => { const p = h.player(g.winner.name); return p.emit("rejoinRoom", { code: g.winner.code, token: g.winner.token, accessToken: p.session() }); })();
      assert.ok(rejoin.error, "the old table is gone, as at every restart");
      assert.equal(saved(h, "apply_online_chips").length, i + 1, "the new server pays nothing again");
    }
    const g = await upToWin(h);
    g.win();
    await until(() => saved(h, "macung_record_game").length === 4 && saved(h, "record_online_round").length === 16);
    assert.equal(h.total(), total + 40000);
    assert.ok(!h.rpc.some((x) => x.replayed));
  }));
  await Promise.all(jobs);
});

// Killed at once: what the database already received is saved, the rest is
// lost. Never paid twice, never chips from nothing — also after a new start.
test("SIGKILL (no warning): the known limits", { concurrency: 4 }, async (t) => {
  const cases = [
    // phase, matcher, chips missing afterwards, credits saved
    ["losers being charged", debitOf(2), 250, 0],
    ["winner being paid", (fn) => fn === "apply_online_chips", 0, 1],
    ["stats being saved", (fn) => fn === "record_online_round", 0, 1],
    ["history being saved", (fn) => fn === "macung_record_game", 0, 1],
  ];
  await Promise.all(cases.map(([phase, match, missing, credits]) => t.test(`${phase}: ${missing} missing, nothing doubled`, () => withServer({ CHIPS_IDEMPOTENT: "1" }, async (h) => {
    const g = await upToWin(h);
    stopAt(h, match, "SIGKILL", { delay: 200 });
    g.win();
    assert.equal((await h.exited).signal, "SIGKILL");
    await wait(500);
    h.hook = null;
    await h.boot();
    await wait(300);
    assert.equal(h.total(), 40000 - missing);
    assert.equal(saved(h, "apply_online_chips").length, credits);
    if (phase === "winner being paid") assert.equal(saved(h, "record_online_round").length + saved(h, "macung_record_game").length, 0, "stats and history are lost");
    assert.ok(saved(h, "record_online_round").length <= 4 && saved(h, "macung_record_game").length <= 1);
    assert.ok(!cats(h, "shutdown.unfinished").length, "nothing can be reported");
  }))));
});
