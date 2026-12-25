// Pika 92: njoftimet push (OneSignal) për ngjarjet e shokëve dhe shpërblimet.
// Çdo vendim (shok i vërtetë? preferenca ON? i dërguar tashmë?) merret në
// databazë nga funksionet macung_push_* me çelësin e serverit. Klienti dërgon
// vetëm "ndodhi diçka me këtë lojtar"; teksti dhe marrësi vendosen këtu.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITE = "https://www.macung.com";

// Where each notification opens the app (the page reads ?njoftim= once, see
// macung src/pushLinks.js). Nothing here joins a room or starts a game.
const LINK = {
  invite:  code => `${SITE}/?njoftim=ftese&dhoma=${code}`,
  request: ()   => `${SITE}/?njoftim=kerkesa`,
  accept:  ()   => `${SITE}/?njoftim=shoket`,
  online:  ()   => `${SITE}/?njoftim=shoket`,
  daily:   ()   => `${SITE}/?njoftim=bonusi`,
  reward:  ()   => `${SITE}/?njoftim=shperblimet`,
};

const TEXT = {
  invite:  name => `${name} të ftoi për një lojë Maçung!`,
  request: name => `${name} të dërgoi një kërkesë për shoqëri.`,
  accept:  name => `${name} e pranoi kërkesën tënde për shoqëri.`,
  online:  name => `${name} sapo hyri online.`,
  daily:   ()   => "Bonusi yt ditor është gati!",
  reward:  ()   => "Urime! Një shpërblim i ri po të pret.",
};

const cleanName = n => (typeof n === "string" ? n.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 24) : "") || "Një shok";

// rpc(name, body) → JSON | null
// send(ids, title, message, from, url) → {ok, sent, reason}: ok only when
// OneSignal accepted the notification for at least one recipient.
// enabled() → false when OneSignal is not configured: nothing is claimed in
// the database and nothing is reported as sent.
function createPush({ rpc, send, now = Date.now, onlineQuietMs = 30 * 60000, enabled = () => true }) {
  const lastSeen = new Map(); // userId → last time they left (for "came online")

  async function call(name, body) {
    try { return await rpc(name, body); } catch { return null; }
  }
  async function deliver(...args) {
    try { const r = await send(...args); return r === true || r?.ok === true; } catch { return false; }
  }

  return {
    // Ftesë për një shok që s'e ka lojën të hapur
    async invite(senderId, recipientId, senderName, code) {
      if (!enabled() || !UUID.test(senderId || "") || !UUID.test(recipientId || "")) return false;
      if (typeof code !== "string" || !/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(code)) return false;
      if (await call("macung_push_invite", { p_sender: senderId, p_recipient: recipientId }) !== true) return false;
      return deliver([recipientId], "Maçung 🃏", TEXT.invite(cleanName(senderName)), senderId, LINK.invite(code));
    },

    // Kërkesë ose pranim shoqërie (verifikohet në databazë që ndodhi vërtet)
    async friendEvent(senderId, recipientId, kind) {
      if (!enabled() || (kind !== "request" && kind !== "accept")) return false;
      if (!UUID.test(senderId || "") || !UUID.test(recipientId || "") || senderId === recipientId) return false;
      const name = await call("macung_push_friend_event", { p_sender: senderId, p_recipient: recipientId, p_kind: kind });
      if (typeof name !== "string") return false;
      return deliver([recipientId], "Maçung", TEXT[kind](cleanName(name)), senderId, LINK[kind]());
    },

    // Thirret kur një llogari hap lidhjen e parë (presence). onlineIds = kush e ka lojën hapur.
    async cameOnline(userId, onlineIds) {
      if (!UUID.test(userId || "")) return 0;
      if (!enabled()) { lastSeen.delete(userId); return 0; }
      const left = lastSeen.get(userId);
      lastSeen.delete(userId);
      if (left && now() - left < onlineQuietMs) return 0; // vetëm rilidhje / rifreskim
      const exclude = [...onlineIds].filter(id => UUID.test(id) && id !== userId).slice(0, 5000);
      const rows = await call("macung_push_online", { p_user: userId, p_exclude: exclude });
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      const ids = rows.map(r => r?.id).filter(id => UUID.test(id || ""));
      if (!ids.length) return 0;
      return await deliver(ids, "Maçung", TEXT.online(cleanName(rows[0]?.name)), userId, LINK.online()) ? ids.length : 0;
    },

    wentOffline(userId) {
      if (!UUID.test(userId || "")) return;
      lastSeen.set(userId, now());
      if (lastSeen.size > 20000) lastSeen.delete(lastSeen.keys().next().value);
    },

    // Pas një raundi online: kush arriti një qëllim të ri
    async rewards(userIds) {
      const ids = [...new Set((userIds || []).filter(id => UUID.test(id || "")))].slice(0, 8);
      if (!ids.length || !enabled()) return 0;
      const rows = await call("macung_push_reward_due", { p_users: ids });
      const due = Array.isArray(rows) ? rows.filter(id => UUID.test(id || "")) : [];
      if (!due.length) return 0;
      return await deliver(due, "Maçung 🏆", TEXT.reward(), null, LINK.reward()) ? due.length : 0;
    },

    // Bonusi ditor (thirret periodikisht)
    async dailyTick(date = new Date(now())) {
      const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hour: "numeric", hourCycle: "h23" }).format(date));
      if (hour < 10 || hour >= 20 || !enabled()) return 0; // jo natën
      const rows = await call("macung_push_daily_due", {});
      const due = Array.isArray(rows) ? rows.filter(id => UUID.test(id || "")) : [];
      let sent = 0;
      for (let i = 0; i < due.length; i += 200) { // OneSignal: deri në 2000 aliase për thirrje
        const part = due.slice(i, i + 200);
        if (await deliver(part, "Maçung 🎁", TEXT.daily(), null, LINK.daily())) sent += part.length;
      }
      return sent;
    },
  };
}

// Which of these accounts allow notifications at all (macung_push_prefs.all_on;
// no row = the default, on). null = the preferences could not be read: then
// nothing is sent. Only for pushes that no macung_push_* function has checked.
async function pushAllowed(userIds, { url = process.env.SUPABASE_URL || "https://dswusdqjvifwodedbygg.supabase.co",
  key = process.env.SUPABASE_SERVICE_ROLE_KEY || "", fetchFn = fetch, report = () => {}, timeoutMs = 5000 } = {}) {
  const ids = [...new Set((userIds || []).filter(id => UUID.test(id || "")))];
  if (!ids.length) return [];
  let status = "config";
  try {
    if (!key) throw new Error("no key");
    status = "error";
    const res = await fetchFn(`${url}/rest/v1/macung_push_prefs?select=user_id,all_on&user_id=in.(${ids.join(",")})`, {
      headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) { status = res.status; throw new Error("prefs"); }
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error("prefs");
    const off = new Set(rows.filter(r => r?.all_on !== true).map(r => String(r?.user_id).toLowerCase()));
    return ids.filter(id => !off.has(id.toLowerCase()));
  } catch {
    report("WARNING", "push", "notification preferences not readable: room push not sent", { status });
    return null;
  }
}

// OneSignal sender. The answer is checked before anything counts as sent:
// configuration, recipients, the block check, the HTTP status, OneSignal's own
// answer (an empty id = nobody subscribed) and a timeout.
// → {ok:true, sent:n} | {ok:false, reason:"config"|"no_targets"|"blocked"|
//    "block_check"|"http_<status>"|"no_recipients"|"timeout"|"error"}
function createOneSignal({ appId, apiKey, fetchFn = fetch, blockPeers = null, report = () => {}, timeoutMs = 8000 }) {
  const enabled = () => !!(appId && apiKey);
  async function send(userIds, title, message, from = null, url = SITE) {
    if (!enabled()) return { ok: false, reason: "config" };
    let targets = [...new Set((userIds || []).filter(id => typeof id === "string" && id))];
    if (!targets.length) return { ok: false, reason: "no_targets" };
    if (from && blockPeers) {
      let peers = null;
      try { peers = await blockPeers(from, fetchFn); } catch { peers = null; }
      if (!peers) return { ok: false, reason: "block_check" };
      targets = targets.filter(id => !peers.has(id));
      if (!targets.length) return { ok: false, reason: "blocked" };
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchFn("https://api.onesignal.com/notifications", {
        method: "POST",
        signal: ctl.signal,
        headers: { "Content-Type": "application/json", "Authorization": `Basic ${apiKey}` },
        body: JSON.stringify({
          app_id: appId,
          include_aliases: { external_id: targets },
          target_channel: "push",
          headings: { en: title },
          contents: { en: message },
          url,
        }),
      });
      let body = null;
      try { body = await res.json(); } catch { body = null; }
      if (!res.ok) {
        report("WARNING", "push", "push refused", { status: res.status });
        return { ok: false, reason: `http_${res.status}` };
      }
      // OneSignal answers 200 with id "" when no recipient is subscribed
      // (never allowed it, reinstalled the app, …): only the count is logged
      if (!body || typeof body.id !== "string" || !body.id) {
        report("WARNING", "push", "push not delivered: no subscribed device", { reason: "no_recipients", requested: targets.length });
        return { ok: false, reason: "no_recipients" };
      }
      return { ok: true, sent: targets.length };
    } catch (e) {
      const reason = ctl.signal.aborted ? "timeout" : "error";
      report("WARNING", "push", "push notification failed", { reason });
      return { ok: false, reason };
    } finally { clearTimeout(timer); }
  }
  return { enabled, send };
}

module.exports = { createPush, createOneSignal, pushAllowed, TEXT, LINK };
