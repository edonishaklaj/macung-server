# AGENTS.md — macung-server (Claude Code + ChatGPT Codex)

Ky është backend-i i lojës online Maçung (Node.js, Express 5, Socket.IO 4), live në https://macung-server.onrender.com.

**Dokumentet kryesore janë te frontend-i:**
- https://github.com/edonishaklaj/macung/blob/main/AGENTS.md — rregullat e plota të bashkëpunimit
- https://github.com/edonishaklaj/macung/blob/main/PROJECT_STATUS.md — arkitektura, rregullat e lojës, databaza, problemet e njohura

(Derisa PR-ja e dokumentimit të bashkohet, ato janë te branch-i `docs/codex-collaboration` i repo-s `macung`.)

## Rregullat bazë

1. **`main` = prodhim.** Push/merge në `main` → Render publikon vetë dhe **ndërpret të gjitha lojërat online në vazhdim** (dhomat janë në memorie). Asnjë push direkt në `main`, asnjë merge pa aprovimin e shprehur të pronarit (Edonis).
2. Punë vetëm në branch (`claude/…` ose `codex/…`) + Pull Request.
3. **Asnjë sekret në git.** `SUPABASE_SERVICE_ROLE_KEY`, `ONESIGNAL_REST_API_KEY` etj. jetojnë vetëm te Render.
4. Rregullat e lojës, tavolinat dhe pagesat nuk ndryshohen pa aprovim.

## Skedarët

| Skedari | Roli |
|---|---|
| `server.js` | Dhomat, radha, kohëmatësi, rilidhja, pagesat, push |
| `handCheck.js`, `meldSolver.js` | Verifikimi i Kënt/Maçung (identik me `macung/src/meldSolver.js`) |
| `chips.js` | Supabase me `service_role`: `verifyUser`, `debitChips`, `applyChips`, `recordOnlineRound` |
| `roomCode.js`, `input.js`, `origins.js` | Kodet e dhomave, validimi/kufijtë, CORS |
| `tests/*.test.js` | Teste `node:test` |

## Sinkronizimi me frontend-in

- `TABLES` këtu = `ONLINE_TABLES` te `macung/src/App.jsx` (centë: 50 = ◆0.50).
- Logjika e kombinimeve ndryshohet në të dy repot njëkohësisht.
- Eventet Socket.IO duhet të mbeten të përputhshme me versionin e frontend-it që është live.

## Testimi

```bash
npm install
node --test tests/*.test.js     # `npm test` është ende placeholder
node server.js                  # port 3001
```

Variablat e mjedisit: `PORT`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ONESIGNAL_APP_ID`, `ONESIGNAL_REST_API_KEY`, `ALLOWED_ORIGINS`, `RECONNECT_GRACE_MS`, `OFFLINE_TURN_MS`, `TURN_TIMEOUT_MS`.

## Probleme të njohura specifike

- `node_modules/` (952 skedarë) është në git dhe mungon `.gitignore` — pastrimi kërkon PR të veçantë dhe aprovim.
- Dhomat humbin kur riniset serveri.
