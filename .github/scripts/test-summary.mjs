// Lexon daljen TAP të `node --test` dhe shkruan përmbledhjen në GitHub Actions:
// numrin e testeve të kaluara/dështuara, kohëzgjatjen dhe emrin e çdo testi që dështoi.
// Përdorimi: node .github/scripts/test-summary.mjs <skedari-i-daljes> "<titulli>"
import { readFileSync, appendFileSync, existsSync } from "node:fs";

const [file, title = "Testet"] = process.argv.slice(2);
const text = file && existsSync(file) ? readFileSync(file, "utf8") : "";
const lines = text.split(/\r?\n/);

const total = {};
for (const l of lines) {
  const m = l.match(/^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([\d.]+)/);
  if (m) total[m[1]] = Number(m[2]);
}

// Emri i plotë i testit që dështoi: skedari > testi (TAP i fut nëntestet me 4 hapësira).
const failed = [];
const stack = [];
for (const l of lines) {
  const sub = l.match(/^(\s*)# Subtest: (.*)$/);
  if (sub) { const d = sub[1].length / 4; stack.length = d; stack[d] = sub[2]; continue; }
  const nok = l.match(/^(\s*)not ok \d+ - (.*?)(\s+#.*)?$/);
  if (nok) {
    const d = nok[1].length / 4;
    const path = stack.slice(0, d).concat(nok[2]).filter(Boolean);
    // Mos e numëro prindin nëse një nëntest i tij është numëruar tashmë.
    if (!failed.some((f) => f.join(" > ").startsWith(path.join(" > ") + " > "))) failed.push(path);
  }
}

const secs = total.duration_ms ? (total.duration_ms / 1000).toFixed(1) + " s" : "?";
const ok = text.length > 0 && (total.fail || 0) === 0 && (total.cancelled || 0) === 0 && total.tests > 0;
let md = `## ${ok ? "✅" : "❌"} ${title}\n\n`;
md += `| Gjithsej | Kaluan | Dështuan | Anuluan | Kohëzgjatja |\n|---|---|---|---|---|\n`;
md += `| ${total.tests ?? "?"} | ${total.pass ?? "?"} | ${total.fail ?? "?"} | ${total.cancelled ?? 0} | ${secs} |\n\n`;
if (!text) md += "Dalja e testeve mungon (testet nuk u nisën).\n";
if (failed.length) {
  md += "### Testet që dështuan\n\n" + failed.map((f) => `- \`${f.join(" › ")}\``).join("\n") + "\n";
  for (const f of failed) console.log(`::error title=Test dështoi::${f.join(" › ")}`);
}
console.log(md);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + "\n");
