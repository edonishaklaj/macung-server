// A fake Supabase for the load test: no real account, only counts the requests.
// Answers after SUPA_MS (a real database is about that far from Render).
const http = require("http");
const ms = Number(process.env.SUPA_MS) || 40;
let count = {};
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url === "/count") { const c = count; count = {}; return res.end(JSON.stringify(c)); }
    const path = req.url.split("?")[0].replace("/rest/v1/", "").replace("/auth/v1/", "auth ").replace("rpc/", "");
    count[path] = (count[path] || 0) + 1;
    let out = true;
    if (path === "auth user") out = { id: id(req.headers.authorization.split("-").pop()), aud: "authenticated", is_anonymous: false };
    else if (path === "profiles") out = [{ balance: 1000000 }];
    else if (path === "macung_list_friends" || path === "macung_active_sanctions") out = [];
    else if (path.startsWith("debit_online_chips")) out = { debited: JSON.parse(body).p_amount, balance: 1000000 };
    else if (path.startsWith("apply_online_chips")) out = 1000000;
    setTimeout(() => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(out)); }, ms);
  });
}).listen(0, "127.0.0.1", function () { process.send({ port: this.address().port }); });
