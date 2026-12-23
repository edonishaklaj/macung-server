// Shared by the multi-disconnect tests: the real server (child process) with
// short timers and a fake Supabase, and socket.io players that can lose the
// connection. (tests/reconnect.test.js from Pika 02 keeps its own copy.)
const http = require("http");
const path = require("path");
const { spawn } = require("child_process");
const { io: ioc } = require("socket.io-client");

// Pika 04: a lost connection must look like one to the server ("transport
// close"); socket.disconnect() is what the exit button does (left on purpose)
function netDrop(s) { s.io.reconnection(false); s.io.engine.close(); }
function netBack(s) { s.io.reconnection(true); s.connect(); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error("timeout: " + fn); await wait(10); }
}

// A free port for a test server. Below 32768: above it the system gives ports
// to outgoing connections, which could take it before the server starts. Checked
// first, because on a port another test file uses the players met the wrong server.
const freePort = async () => {
  for (;;) {
    const port = 10000 + Math.floor(Math.random() * 22000);
    const free = await new Promise((resolve) => {
      const s = http.createServer().on("error", () => resolve(false));
      s.listen(port, () => s.close(() => resolve(true)));
    });
    if (free) return port;
  }
};

function harness(env, { nodeArgs = [] } = {}) {
  // Pika 06: rpc = every database call the server made (test accounts only);
  // opening = starting balance per token; hook(fn, body) may answer
  // {status} (an error) and/or {delay} (a slow database) for one call
  const h = { balances: {}, ids: {}, logs: [], sockets: [], rpc: [], opening: {}, hook: null };
  const uid = (token) => {
    if (!h.ids[token]) {
      const n = String(Object.keys(h.ids).length + 1).padStart(12, "0");
      h.ids[token] = `00000000-0000-4000-8000-${n}`;
      h.balances[h.ids[token]] = h.opening[token] ?? h.defaultBalance ?? 10000;
    }
    return h.ids[token];
  };
  h.sanctions = {};
  h.total = () => Object.values(h.balances).reduce((a, b) => a + b, 0);
  h.balanceOf = (p) => h.balances[h.ids["t-" + p.name]];
  const supa = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const send = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      send.res = res;
      send.fail = (status) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end('{"message":"test error"}'); };
      if (req.url === "/auth/v1/user") return auth(req.headers.authorization.slice(7), send);
      // Pika 48: the balance read before a rematch (h.balanceDown = not readable)
      if (req.url.startsWith("/rest/v1/profiles?")) {
        const id = new URL(req.url, "http://x").searchParams.get("id").replace(/^eq\./, "");
        // Pika 98: names and avatars of many accounts in one query (h.profiles = id → {name, icon})
        if (id.startsWith("in.(")) {
          const ids = id.slice(4, -1).split(",");
          (h.profileReads || (h.profileReads = [])).push(ids);
          return h.profilesDown ? send.fail(h.profilesDown) : send(ids.filter((x) => h.profiles?.[x]).map((x) => ({ id: x, ...h.profiles[x] })));
        }
        h.balanceReads = (h.balanceReads || 0) + 1;
        // h.balanceDelay = a slow database (ms); the value is read when it answers
        const answer = () => {
          if (h.balanceDown) return send.fail(h.balanceDown);
          if (h.balanceFail && h.balanceFail === id) return send.fail(503);   // one account's read fails
          return send(id in h.balances ? [{ balance: h.balances[id] }] : []);
        };
        return h.balanceDelay ? setTimeout(answer, h.balanceDelay) : answer();
      }
      // «Të gjitha njoftimet» of the accounts (h.pushOff = ids with it off; h.prefsDown = not readable)
      if (req.url.startsWith("/rest/v1/macung_push_prefs?")) {
        if (h.prefsDown) return send.fail(h.prefsDown);
        const ids = new URL(req.url, "http://x").searchParams.get("user_id").slice(4, -1).split(",");
        return send(ids.filter((x) => h.pushOff?.has(x)).map((user_id) => ({ user_id, all_on: false })));
      }
      const b = body ? JSON.parse(body) : {};
      const fn = req.url.split("/").pop();
      if (fn === "macung_list_friends" && h.friendPage) return send(h.friendPage(req.headers.authorization,b));
      const how = (h.hook && h.hook(fn, b)) || {};
      // how.lose = the request never reaches the database
      setTimeout(() => (how.lose ? res.destroy() : h.database ? real(fn, b, how, send) : answer(fn, b, how, send)), how.delay || 0);
    });
  });
  // Test sessions only (no real account): "t-…" = a signed-in account,
  // "anon-…" = an anonymous Supabase account, anything else = refused (401).
  // h.authDown = the auth service fails (status, or "drop" = no answer);
  // h.authDelay = ms before the answer; h.authCalls = tokens checked.
  h.authCalls = [];
  function auth(token, send) {
    h.authCalls.push(token);
    setTimeout(() => {
      if (h.authDown === "drop") return send.res.destroy();
      if (h.authDown) return send.fail(h.authDown);
      if (token.startsWith("t-")) return send({ id: uid(token), aud: "authenticated", is_anonymous: false });
      if (token.startsWith("anon-")) return send({ id: uid(token), aud: "authenticated", is_anonymous: true });
      return send.fail(401);
    }, h.authDelay || 0);
  }
  // h.database(fn, body) → {status, data}: a real test database instead of the
  // fake one below (atomicRound.test.js with ATOMIC_PG)
  async function real(fn, b, how, send) {
    if (how.status) return send.fail(how.status);
    const { status, data } = await h.database(fn, b);
    h.rpc.push({ fn, body: b, status });
    if (status !== 200) return send.fail(status);
    return how.after ? send.fail(how.after) : how.drop ? send.res.destroy() : send(data);
  }
  // Like the SQL functions: never below 0, a failed call changes nothing.
  // Korrigjimi 01: how.after = the change IS saved, then that error status is
  // answered; how.drop = saved, then the connection is cut (answer lost).
  // *_once functions (CHIPS_IDEMPOTENT=1) save each p_op once, like the
  // migration 20261214120000_chips_idempotency.sql; h.ops = stored answers.
  h.ops = {};
  // CHIPS_ATOMIC=1: like settle_online_round() in 20261230120000 (the SQL itself
  // is tested on PostgreSQL). All in one step; every inner step is also written
  // to h.rpc, so the same checks work for both ways of paying.
  h.settled = {};
  function settle({ p_round, p_players, p_history }) {
    const req = JSON.stringify([p_players, p_history]);
    if (h.settled[p_round]) return h.settled[p_round].req === req ? { ...h.settled[p_round].out, replayed: true } : null;
    const step = (fn, kind, x, body, change) => {
      const p_op = `${p_round}-${kind}-${x.seat}`;
      if (!h.ops[p_op]) { h.ops[p_op] = change(); h.rpc.push({ fn, body: { p_op, p_user: x.user_id, ...body } }); }
      return h.ops[p_op];
    };
    const take = (x) => {
      if (!x.user_id || !(x.amount > 0)) return { debited: 0, balance: null };
      return step("debit_online_chips", { surrender: "s", loss: "l", left: "x" }[x.outcome], x, { p_amount: x.amount }, () => {
        const debited = Math.min(h.balances[x.user_id] || 0, x.amount);
        h.balances[x.user_id] -= debited;
        return { debited, balance: h.balances[x.user_id] };
      });
    };
    const out = p_players.map((x) => { const t = x.outcome === "win" ? null : take(x); return { seat: x.seat, delta: t ? 0 - t.debited || 0 : 0, balance: x.outcome === "surrender" ? null : t?.balance ?? null }; });
    const due = 0 - out.reduce((a, x) => a + x.delta, 0) || 0, w = p_players.findIndex((x) => x.outcome === "win"), W = p_players[w];
    out[w].delta = due;
    if (W.user_id && due > 0) out[w].balance = step("apply_online_chips", "w", W, { p_delta: due }, () => ({ balance: (h.balances[W.user_id] += due) })).balance;
    p_players.forEach((x, i) => { if (x.user_id) step("record_online_round", "t", x, { p_won: i === w, p_amount: Math.abs(out[i].delta) }, () => ({ recorded: true })); });
    if (p_history) {
      const { details: d, ...rest } = p_history;
      h.rpc.push({ fn: "macung_record_game", body: { p_game_id: p_round, ...Object.fromEntries(Object.entries(rest).map(([k, v]) => ["p_" + k, v])),
        p_details: { ...d, participants: d.participants.map((x, i) => ({ ...x, delta: out[i].delta })) },
        p_rows: p_players.map((x, i) => ({ user_id: x.user_id, outcome: x.outcome, chips_delta: out[i].delta })).filter((x) => x.user_id) } });
    }
    h.settled[p_round] = { req, out: { replayed: false, players: out } };
    return h.settled[p_round].out;
  }
  function answer(fn, b, how, send) {
    const once = fn.endsWith("_once");
    const base = once ? fn.slice(0, -5) : fn;
    if (fn === "settle_online_round") {
      if (how.status) { h.rpc.push({ fn, body: b, failed: how.status }); return send.fail(how.status); }
      const out = settle(b);
      h.rpc.push({ fn, body: b, ...(out?.replayed ? { replayed: true } : {}) });
      if (!out) return send.fail(400);
      return how.after ? send.fail(how.after) : how.drop ? send.res.destroy() : send(out);
    }
    if (how.status) { h.rpc.push({ fn: base, body: b, failed: how.status }); return send.fail(how.status); }
    let out;
    if (once && h.ops[b.p_op]) { out = { ...h.ops[b.p_op], replayed: true }; h.rpc.push({ fn: base, body: b, replayed: true }); }
    else {
      h.rpc.push({ fn: base, body: b, ...(how.after || how.drop ? { lost: true } : {}) });
      if (h.answers && base in h.answers) {
        out = h.answers[base](b);   // a test's own answer for one function
      } else if (base === "debit_online_chips") {
        const d = Math.max(0, Math.min(h.balances[b.p_user] || 0, b.p_amount));
        h.balances[b.p_user] -= d;
        out = { debited: d, balance: h.balances[b.p_user] };
      } else if (base === "apply_online_chips") {
        h.balances[b.p_user] = Math.max(0, (h.balances[b.p_user] || 0) + b.p_delta);
        out = once ? { balance: h.balances[b.p_user] } : h.balances[b.p_user];
      } else if (base === "macung_server_safety") {
        // Pika 49: like the SQL function (h.safety can change the answer)
        out = h.safety ? h.safety(b) : b.p_action === "block" ? "block" : "reported";
      } else if (base === "macung_server_public_profile") {
        // Pika 59: like the SQL function: public fields only, [] for a blocked pair
        out = h.profile ? h.profile(b) : [{ name: "DB", icon: null, wins: 63, losses: 37, macung_wins: 5, kent_wins: 58, surrenders: 9, friendship: "none" }];
      } else if (base === "macung_server_friend") {
        out = h.friend ? h.friend(b) : "sent";
      } else if (base === "macung_active_sanctions") {
        // Pika 99: h.sanctions[id] = {category, until (ms) or null}; the time decides, like in SQL
        out = b.p_users.filter((u) => h.sanctions[u] && (h.sanctions[u].until === null || h.sanctions[u].until > Date.now()))
          .map((u) => ({ user_id: u, category: h.sanctions[u].category, ends_at: null, seconds_left: h.sanctions[u].until === null ? null : (h.sanctions[u].until - Date.now()) / 1000 }));
      } else out = once ? { recorded: true } : true;
      if (once) h.ops[b.p_op] = typeof out === "object" ? out : { value: out };
    }
    if (how.after) return send.fail(how.after);
    if (how.drop) return send.res.destroy();
    return send(once && typeof out === "object" ? { ...out, replayed: !!out.replayed } : out);
  }

  h.start = async () => {
    await new Promise((r) => supa.listen(0, r));
    await h.boot();
  };
  // Also used to start a new server (new process, same database) after a stop
  h.boot = async () => {
    const from = h.logs.length;
    const port = await freePort();
    h.URL = `http://127.0.0.1:${port}`;
    h.server = spawn(process.execPath, [...nodeArgs, path.join(__dirname, "..", "..", "server.js")], {
      env: { ...process.env, PORT: String(port), SUPABASE_URL: `http://127.0.0.1:${supa.address().port}`,
        SUPABASE_SERVICE_ROLE_KEY: "test", TURN_TIMEOUT_MS: "60000", MONITOR_SALT: "test-salt", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    h.server.stdout.on("data", (d) => h.logs.push(...String(d).split("\n").filter(Boolean)));
    h.server.stderr.on("data", (d) => h.logs.push(...String(d).split("\n").filter(Boolean)));
    h.exited = new Promise((r) => h.server.on("exit", (code, signal) => r({ code, signal })));
    await until(() => h.logs.slice(from).some((l) => l.includes("Macung server on port")))
      .catch((e) => { throw new Error(`server did not start: ${h.logs.slice(from).join(" | ").slice(0, 600)}`, { cause: e }); });
  };
  h.stop = () => {
    // MONITOR_DUMP=<file>: append every [MONITOR] report of this server (to look for false alarms)
    if (process.env.MONITOR_DUMP) require("fs").appendFileSync(process.env.MONITOR_DUMP, h.logs.filter((l) => l.startsWith("[MONITOR] ")).map((l) => l + "\n").join(""));
    h.sockets.forEach((s) => s.close()); h.server.kill("SIGKILL"); supa.close();
  };
  // Pika 09: the log shows a room ref, never the room code
  h.roomRef = (code) => "r" + require("crypto").createHmac("sha256", (env && env.MONITOR_SALT) || "test-salt").update(String(code)).digest("hex").slice(0, 8);
  h.roomDeleted = (code) => h.logs.some((l) => l === `Room deleted: ${h.roomRef(code)}`);
  // Pika 09: the [MONITOR] reports written so far
  h.reports = () => h.logs.filter((l) => l.startsWith("[MONITOR] ")).map((l) => JSON.parse(l.slice(10)));

  h.player = (name) => {
    const p = { name, events: [], hand: [], state: null };
    p.connect = () => {
      const s = ioc(h.URL, { transports: ["websocket"], reconnectionDelay: 50, reconnectionDelayMax: 100, forceNew: true });
      p.s = s; h.sockets.push(s);
      // Pika 07: the server drops a player's messages above 20/s (B4, burst
      // 40). A test plays much faster than a person, so it waits for its turn
      // the same way: messages keep their order and none is dropped.
      const send = s.emit.bind(s), queue = [];
      let tokens = 40, last = Date.now(), timer = null;
      const pump = () => {
        timer = null;
        while (queue.length) {
          const t = Date.now();
          tokens = Math.min(40, tokens + ((t - last) / 1000) * 19); last = t;
          if (tokens < 1) { timer = setTimeout(pump, Math.ceil(((1 - tokens) / 19) * 1000)); return; }
          tokens -= 1; send(...queue.shift());
        }
      };
      s.emit = (...args) => { queue.push(args); if (!timer) pump(); return s; };
      // messages that would go out right now, without waiting
      p.free = () => (queue.length ? 0 : Math.floor(Math.min(40, tokens + ((Date.now() - last) / 1000) * 19)));
      s.onAny((ev, data) => p.events.push({ ev, data }));
      s.on("gameUpdate", (d) => (p.state = d));
      s.on("yourHand", ({ hand }) => (p.hand = hand));
      s.on("roomUpdate", (d) => (p.room = d));
      s.io.on("reconnect", () => { if (p.code) p.rejoin(); });
      return s;
    };
    p.emit = (ev, data) => new Promise((r) => p.s.emit(ev, data, r));
    // the page sends its current session with every rejoin
    p.session = () => (p.guest ? undefined : "t-" + p.name);
    p.rejoin = () => p.emit("rejoinRoom", { code: p.code, token: p.token, accessToken: p.session() }).then((res) => (p.rejoinRes = res));
    // Internet lost (the server sees "transport close"); no reconnect until back()
    p.drop = () => netDrop(p.s);
    // Leaving on purpose, like the game's exit button: leaveRoom, then close
    p.leave = () => { p.s.emit("leaveRoom", { code: p.code }); p.s.disconnect(); };
    p.back = async () => {
      netBack(p.s);
      await new Promise((r) => p.s.once("connect", r));
      return p.rejoin();
    };
    // Pika 12: the page is refreshed — a new connection with no table, which
    // takes the seat again with the stored token (Pika 11, fresh rejoin)
    p.refresh = async () => {
      netDrop(p.s);
      await wait(20);
      p.hand = []; p.state = null;
      p.connect();
      await new Promise((r) => p.s.once("connect", r));
      return p.emit("rejoinRoom", { code: p.code, token: p.token, fresh: true, accessToken: p.session() }).then((res) => (p.rejoinRes = res));
    };
    p.saw = (ev) => p.events.filter((e) => e.ev === ev);
    p.connect();
    return p;
  };

  // Pika 06: guests = indexes of players without an account (no token);
  // balances = starting balance per player index (accounts only)
  h.table = async (n = 3, tableId = 1, { guests = [], balances = [] } = {}) => {
    const ps = [];
    for (let i = 0; i < n; i++) {
      const p = h.player(`P${i}${Math.random().toString(36).slice(2, 6)}`);
      p.guest = guests.includes(i);
      if (balances[i] !== undefined) h.opening["t-" + p.name] = balances[i];
      ps.push(p);
    }
    const tok = (p) => (p.guest ? undefined : "t-" + p.name);
    const r0 = await ps[0].emit("createRoom", { playerName: ps[0].name, tableId, accessToken: tok(ps[0]) });
    Object.assign(ps[0], { code: r0.code, token: r0.token, seat: r0.seat });
    for (const p of ps.slice(1)) {
      const r = await p.emit("joinRoom", { playerName: p.name, code: r0.code, accessToken: tok(p) });
      Object.assign(p, { code: r.code, token: r.token, seat: r.seat });
    }
    ps[0].s.emit("startGame", { code: r0.code });
    await until(() => ps.every((p) => p.state && p.hand.length >= 14));
    return ps;
  };
  h.join = async (code) => {
    const q = h.player("Q" + Math.random().toString(36).slice(2, 6));
    const r = await q.emit("joinRoom", { playerName: q.name, code, accessToken: "t-" + q.name });
    Object.assign(q, { code: r.code, token: r.token, seat: r.seat, pending: r.pending });
    return q;
  };
  return h;
}

const bySeat = (ps, seat) => ps.find((p) => p.seat === seat);
// whose turn it is, read from an online player's latest state
const cur = (ps, viewer = ps.find((p) => p.s.connected) || ps[0]) => bySeat(ps, viewer.state.current);

// One normal move by the current player (must be online)
async function move(ps) {
  const p = cur(ps);
  const round = p.state.roundNum, n = p.events.length;
  if (p.state.phase === "draw") { p.s.emit("drawDeck", { code: p.code }); await until(() => p.state.phase === "discard"); }
  const c = p.hand.find((x) => !x.isJoker);
  p.s.emit("discardCard", { code: p.code, cardId: c.id });
  await until(() => p.events.length > n && p.state.roundNum === round && p.state.phase === "draw" && p.state.current !== p.seat);
}

// End the round: the current player surrenders until one player is left
// (only works while nobody has drawn yet in this round besides the dealer)
async function surrenderAll(ps, keep) {
  for (;;) {
    const p = cur(ps, keep);
    if (p === keep || p.saw("gameFinished").length) break;
    const n = keep.events.length;
    p.s.emit("surrender", { code: p.code });
    await until(() => keep.events.length > n && (keep.saw("gameFinished").length || cur(ps, keep) !== p));
    if (keep.saw("gameFinished").length) break;
  }
}

// All the cards in play (hands + deck count + discards) — never lost or doubled
function cardCount(ps, viewer) {
  const st = viewer.state;
  const inHands = st.players.reduce((a, x) => a + x.cardCount, 0);
  return inHands + st.deckCount + st.discard.length;
}

module.exports = { freePort, netDrop, netBack, harness, wait, until, bySeat, cur, move, surrenderAll, cardCount };
