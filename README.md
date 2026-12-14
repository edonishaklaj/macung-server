# macung-server

Serveri online i lojës me letra **Maçung**: dhomat, radhët, kartat, chips dhe rilidhja e lojtarëve.

Frontend-i (React) është në repository-n `edonishaklaj/macung`.

## Teknologjitë

- Node.js (CommonJS), **Express 5**, **Socket.IO 4.8**, `cors`
- Supabase (chips / statistika) përmes REST, me `SUPABASE_SERVICE_ROLE_KEY` vetëm në server
- OneSignal (njoftime push), opsionale
- Testet: `node:test` + `socket.io-client` (devDependency)
- Publikimi: Render (web service, plan falas)

## Struktura

| Skedari | Roli |
|---|---|
| `server.js` | Serveri: dhomat, eventet Socket.IO, radhët, pagesat e raundit |
| `chips.js` | Thirrjet në Supabase për chips (me përsëritje) |
| `meldSolver.js`, `handCheck.js` | Kontrolli i kombinimeve dhe i dorës |
| `input.js` | Validimi i të dhënave që vijnë nga klientët |
| `roomCode.js` | Kodet e dhomave |
| `origins.js` | Faqet e lejuara (CORS) |
| `monitor.js`, `gameCheck.js`, `clientReports.js` | Monitorimi i gabimeve (Pika 09) |
| `tests/` | Testet automatike (`tests/helpers/harness.js` nis një server të vërtetë me Supabase të simuluar) |
| `.github/workflows/ci.yml` | CI në GitHub Actions (Pika 08) |

## Instalimi lokal

```bash
npm ci
```

```bash
npm start
```

Serveri hapet në `http://localhost:3001` (ose `PORT`). Pa `SUPABASE_SERVICE_ROLE_KEY` loja funksionon, por chips nuk paguhen.
Variablat e ambientit janë te `.env.example` (vetëm emrat, pa vlera). Mos përdor kredencialet e prodhimit lokalisht.

## Testet

```bash
npm test
```

129 teste (~3 min). Nuk prekin databazën e prodhimit: përdorin Supabase të simuluar dhe nuk dërgojnë njoftime.

## Publikimi

Render: `npm install` → `node server.js`, publikim automatik nga `main`.
`node_modules` nuk versionohet; Render e instalon vetë nga `package-lock.json`.

## Dokumente të tjera

- `CI.md` – si funksionon CI
- `MONITORING.md` – monitorimi i gabimeve dhe si lexohen raportet në Render Logs

## Rregullat për Claude Code dhe Codex

- Çdo ndryshim në branch të veçantë + PR draft; asnjë push direkt në `main`.
- Mos ndrysho rregullat e lojës, ekonominë e chips, tavolinat ose kohët pa miratim.
- Mos vendos sekrete në kod; vetëm në Render → Environment.
- Para PR: `npm ci && npm test` duhet të kalojnë.
- Rregullat e plota të bashkëpunimit (`AGENTS.md`) janë në PR-në e Codex-it (`docs/codex-collaboration`) dhe duhen bashkuar së pari.
