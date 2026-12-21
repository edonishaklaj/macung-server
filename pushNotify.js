// Pika 92: njoftimet push (OneSignal) për ngjarjet e shokëve dhe shpërblimet.
// Çdo vendim (shok i vërtetë? preferenca ON? i dërguar tashmë?) merret në
// databazë nga funksionet macung_push_* me çelësin e serverit. Klienti dërgon
// vetëm "ndodhi diçka me këtë lojtar"; teksti dhe marrësi vendosen këtu.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SITE = "https://www.macung.com";

const TEXT = {
  invite:  name => `${name} të ftoi për një lojë Maçung!`,
  request: name => `${name} të dërgoi një kërkesë për shoqëri.`,
  accept:  name => `${name} e pranoi kërkesën tënde për shoqëri.`,
  online:  name => `${name} sapo hyri online.`,
  daily:   ()   => "Bonusi yt ditor është gati!",
  reward:  ()   => "Urime! Një shpërblim i ri po të pret.",
};

const cleanName = n => (typeof n === "string" ? n.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 24) : "") || "Një shok";

// rpc(name, body) → JSON | null ; send(ids, title, message, from, url) → Promise
function createPush({ rpc, send, now = Date.now, onlineQuietMs = 30 * 60000 }) {
  const lastSeen = new Map(); // userId → last time they left (for "came online")

  async function call(name, body) {
    try { return await rpc(name, body); } catch { return null; }
  }

  return {
    // Ftesë për një shok që s'e ka lojën të hapur
    async invite(senderId, recipientId, senderName, code) {
      if (!UUID.test(senderId || "") || !UUID.test(recipientId || "")) return false;
      if (await call("macung_push_invite", { p_sender: senderId, p_recipient: recipientId }) !== true) return false;
      await send([recipientId], "Maçung 🃏", TEXT.invite(cleanName(senderName)), senderId, `${SITE}/online#dhoma=${code}`);
      return true;
    },

    // Kërkesë ose pranim shoqërie (verifikohet në databazë që ndodhi vërtet)
    async friendEvent(senderId, recipientId, kind) {
      if (kind !== "request" && kind !== "accept") return false;
      if (!UUID.test(senderId || "") || !UUID.test(recipientId || "") || senderId === recipientId) return false;
      const name = await call("macung_push_friend_event", { p_sender: senderId, p_recipient: recipientId, p_kind: kind });
      if (typeof name !== "string") return false;
      await send([recipientId], "Maçung", TEXT[kind](cleanName(name)), senderId, `${SITE}/profili`);
      return true;
    },

    // Thirret kur një llogari hap lidhjen e parë (presence). onlineIds = kush e ka lojën hapur.
    async cameOnline(userId, onlineIds) {
      if (!UUID.test(userId || "")) return 0;
      const left = lastSeen.get(userId);
      lastSeen.delete(userId);
      if (left && now() - left < onlineQuietMs) return 0; // vetëm rilidhje / rifreskim
      const exclude = [...onlineIds].filter(id => UUID.test(id) && id !== userId).slice(0, 5000);
      const rows = await call("macung_push_online", { p_user: userId, p_exclude: exclude });
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      const ids = rows.map(r => r?.id).filter(id => UUID.test(id || ""));
      if (ids.length) await send(ids, "Maçung", TEXT.online(cleanName(rows[0]?.name)), userId, `${SITE}/`);
      return ids.length;
    },

    wentOffline(userId) {
      if (!UUID.test(userId || "")) return;
      lastSeen.set(userId, now());
      if (lastSeen.size > 20000) lastSeen.delete(lastSeen.keys().next().value);
    },

    // Pas një raundi online: kush arriti një qëllim të ri
    async rewards(userIds) {
      const ids = [...new Set((userIds || []).filter(id => UUID.test(id || "")))].slice(0, 8);
      if (!ids.length) return 0;
      const rows = await call("macung_push_reward_due", { p_users: ids });
      const due = Array.isArray(rows) ? rows.filter(id => UUID.test(id || "")) : [];
      if (due.length) await send(due, "Maçung 🏆", TEXT.reward(), null, `${SITE}/profili`);
      return due.length;
    },

    // Bonusi ditor (thirret periodikisht)
    async dailyTick(date = new Date(now())) {
      const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", hour: "numeric", hourCycle: "h23" }).format(date));
      if (hour < 10 || hour >= 20) return 0; // jo natën
      const rows = await call("macung_push_daily_due", {});
      const due = Array.isArray(rows) ? rows.filter(id => UUID.test(id || "")) : [];
      for (let i = 0; i < due.length; i += 200) // OneSignal: deri në 2000 aliase për thirrje
        await send(due.slice(i, i + 200), "Maçung 🎁", TEXT.daily(), null, `${SITE}/`);
      return due.length;
    },
  };
}

module.exports = { createPush, TEXT };
