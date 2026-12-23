// A real throwaway PostgreSQL as the harness's database: every migration of the
// macung repo is applied, the server's rpc calls run as service_role like in
// Supabase. Never production: only a local address is accepted.
const { execFile, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const lit = (v) => (v === null || v === undefined ? "null" : typeof v === "number" || typeof v === "boolean" ? String(v)
  : `'${(typeof v === "string" ? v : JSON.stringify(v)).replace(/'/g, "''")}'`);

function database(url, supabaseDir, { skip = [] } = {}) {
  if (!/@(localhost|127\.0\.0\.1)[:/]/.test(url)) throw new Error("only a local test Postgres");
  const name = `atomic_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const own = url.replace(/\/[^/]*$/, "/" + name);
  const run = (target, args) => execFileSync("psql", [target, "-v", "ON_ERROR_STOP=1", "-qAt", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  run(url, ["-c", `create database ${name}`]);
  const dir = path.join(supabaseDir, "migrations");
  const files = ["tests/stub.sql", "tests/baseline.sql"].map((f) => path.join(supabaseDir, f))
    .concat(fs.readdirSync(dir).sort().filter((f) => !skip.includes(f)).map((f) => path.join(dir, f)));
  run(own, files.flatMap((f) => ["-f", f]));
  run(own, ["-c", `insert into auth.users(id) select ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid from generate_series(1, 60) g`,
    "-c", `insert into public.profiles(id, name, balance) select ('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid, 'T', 10000 from generate_series(1, 60) g`]);
  return {
    sql: (q) => run(own, ["-c", q]),
    file: (f) => run(own, ["-f", path.join(supabaseDir, f)]),
    // like PostgREST: 404 for a missing function, 400 for a refusal, 500 for a cut connection
    call: (fn, body) => new Promise((resolve) => {
      const q = `select to_json(public.${fn}(${Object.entries(body).map(([k, v]) => `${k} => ${lit(v)}`).join(", ")}))`;
      execFile("psql", [own, "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-qAt", "-c", "set role service_role", "-c", q], (err, out, stderr) => {
        if (!err) return resolve({ status: 200, data: out.trim() ? JSON.parse(out) : null });
        const code = /ERROR:\s+(\w{5}):/.exec(stderr)?.[1];
        resolve({ status: code === "42883" ? 404 : /^(40|57|53)/.test(code || "57") ? 500 : 400, data: null });
      });
    }),
    drop: () => run(url, ["-c", `drop database if exists ${name} with (force)`]),
  };
}

module.exports = { database };
