# CI – testet automatike (GitHub Actions)

Workflow: `.github/workflows/ci.yml` (emri **CI**, kontrolli **Server tests**).

## Kur ekzekutohet
- Kur hapet një Pull Request dhe në çdo push të ri në të (një push i ri anulon ekzekutimin e vjetër).
- Në push te `main`.
- Me dorë: Actions → CI → Run workflow.

## Çfarë ekzekuton
1. `npm ci`
2. `npm test` = `node --test --test-timeout=300000 tests/*.test.js` (një herë, jo dy herë)
3. Përmbledhja: numri i testeve të kaluara/dështuara, kohëzgjatja dhe emri i çdo testi që dështoi (te "Summary" e ekzekutimit dhe si shënim ❌).

Çdo skedar i ri `tests/*.test.js` përfshihet automatikisht.

## Para çdo publikimi (Claude Code dhe Codex)
- Kontrolli **CI / Server tests** duhet të jetë ✅ në PR para se pronari ta bashkojë në `main` (Render publikon vetë nga `main`).
- Lokalisht: `npm test` (rreth 1–4 min; `cardsSimulation` luan 1 000+ raunde).

## Siguria
- Leje vetëm `contents: read`; asnjë sekret; `SUPABASE_*` dhe `ONESIGNAL_*` janë bosh në CI.
- Testet përdorin serverin e vërtetë me Supabase të rremë (`tests/helpers/harness.js`): asnjë llogari ose bilanc real, asnjë push/email real.
- `.github/workflows/claude-docs-check.yml` (branch-i i Codex) është i veçantë dhe nuk preket nga ky workflow.

## Monitorimi
Gabimet: shih `MONITORING.md` (Render Logs, kërko `[MONITOR]`).
