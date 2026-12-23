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
| `admin.js` | API private e administratorit `/api/admin/*` (Pika 97) |
| `adminMonitoring.js` | Lojtarët online dhe tavolinat për panelin e administratorit (Pika 98) |
| `adminStatistics.js` | Statistikat e platformës dhe eksporti CSV, vetëm lexim (Pika 100) |
| `shutdown.js` | Mbyllja e sigurt: përfundon pagesat, statistikat dhe historikun e nisur para se serveri të ndalet |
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

Serveri hapet në `http://localhost:3001` (ose `PORT`). Pa `SUPABASE_SERVICE_ROLE_KEY` loja online nuk hapet: llogaria nuk mund të verifikohet (`AUTH_UNAVAILABLE`).
Variablat e ambientit janë te `.env.example` (vetëm emrat, pa vlera). Mos përdor kredencialet e prodhimit lokalisht.

## Loja online vetëm me llogari

`createRoom`, `joinRoom`, `findRoom` dhe `rejoinRoom` kërkojnë `accessToken` të sesionit Supabase,
të verifikuar nga serveri (`verifyAccount` në `chips.js`) para çdo dhome, vendi apo rikthimi. Nuk ka hyrje si Guest.

| `code` në përgjigje | Kuptimi | Faqja |
|---|---|---|
| `AUTH_REQUIRED` | pa sesion, sesion i pavlefshëm/i skaduar ose llogari anonime | hap «Kyçu» |
| `AUTH_UNAVAILABLE` (`retry:true`) | verifikimi nuk u bë dot tani (Supabase/rrjeti) | provo përsëri |
| `SEAT_OTHER_ACCOUNT` | tokeni i vendit me sesion të një llogarie tjetër | vendi nuk merret |

`rejoinRoom` kërkon tokenin e vendit dhe sesionin e së njëjtës llogari; pronari nuk zhvendoset para se verifikimi të ketë sukses.
Numëruesi `/presence` mbetet edhe për vizitorët.

## Administrimi (Pika 97)

`GET /api/admin/me` me `Authorization: Bearer <Supabase access token>`. Çdo rrugë e `/api/admin/*` kalon nga `requireAdmin`
(`admin.js`): llogaria verifikohet në Supabase për çdo kërkesë dhe id-ja duhet të jetë e barabartë me `ADMIN_USER_ID` (Render → Environment).

| Statusi | Kuptimi |
|---|---|
| 200 | administrator (`{"admin":true}`) |
| 401 | pa sesion, sesion i pavlefshëm/i skaduar ose llogari anonime |
| 403 | llogari e vlefshme, por jo administrator |
| 429 | shumë kërkesa (`Retry-After`, `retryAfter` në sekonda) |
| 503 | Supabase nuk u arrit, ose `ADMIN_USER_ID` mungon / nuk është UUID |

Refuzimet shkruhen në log si `[MONITOR] … "cat":"admin.access"`, pa token, email ose adresë.

`GET /api/admin/monitoring` (Pika 98, `adminMonitoring.js`): lojtarët online dhe tavolinat, vetëm lexim. Përgjigjja ndërtohet
fushë për fushë: pa letra, radhë, kod dhome, token, id llogarie, adresë ose email. Emrat dhe avatarët lexohen me një pyetje
për deri 100 llogari dhe mbahen 5 minuta. Kufiri i kërkesave është i njëjti si për `/me` (120 për 5 minuta nga një adresë).

### Përdoruesit, pezullimet, raportimet (Pika 99)

Punon vetëm me `ADMIN_MODERATION=1`, pasi të jetë aplikuar migrimi `20261228120000_admin_moderation.sql` (repo i faqes).
Pa të: këto rrugë kthejnë 503 `NOT_ENABLED` dhe loja nuk bën asnjë kërkesë shtesë.

| Rruga (`/api/admin…`) | Çka bën |
|---|---|
| `POST /users/search` | lista: kërkim (emër, email, id), filtër, renditje, faqe. Kërkimi është në trup, jo në adresë |
| `GET /users/:id`, `/users/:id/games` | detajet private (edhe emaili), lojërat |
| `POST /users/:id/suspend`, `/unsuspend` | pezullim / zhbllokim, me arsye dhe `requestId` |
| `GET /sanctions`, `/audit` | pezullimet, historiku administrativ (vetëm lexim) |
| `GET /reports`, `/reports/:id`, `POST /reports/:id` | raportimet e Pikës 49: statusi dhe shënimi privat |

Masa dhe historiku shkruhen në një transaksion; i njëjti `requestId` pranohet një herë. Masat: 30 për 5 minuta (`ADMIN_ACTION_MAX`).
`suspensions.js` pyet databazën në krijim, hyrje, kërkim loje, para çdo shpërndarjeje dhe te revanshi. Raundi në zhvillim
luhet deri në fund si zakonisht (edhe me rilidhje). Nëse pezullimet nuk lexohen dot, loja e re nuk fillon (`AUTH_UNAVAILABLE`).

### Statistikat (Pika 100)

Vetëm lexim. Llogaritjet bëhen në PostgreSQL (migrimi `20261229120000_admin_statistics.sql` në repon e faqes, pas atij të Pikës 99);
pa migrimin, rrugët kthejnë 501 `NOT_INSTALLED`. Nuk ka variabël të re.

| Rruga (`/api/admin…`) | Çka kthen |
|---|---|
| `GET /stats/overview` | gjendja tani: llogaritë, aktivët 1/7/30 ditë, raundet, pezullimet, raportimet |
| `GET /stats/period?range=…` | periudha: `today`, `yesterday`, `7d`, `30d`, `month`, `lastMonth`, `year`, `all`, `custom` (`from`, `to`) |
| `GET /stats/export?section=…&range=…` | CSV: `summary`, `days`, `hours`, `tables`, `players`; pa email, id ose token |

Ditët janë në Europe/Zurich, të dhënat në UTC. Raundet numërohen sipas `game_id`, jo sipas rreshtave. Historia ekziston vetëm kur
`GAME_HISTORY=1`; koha e pambuluar kthehet `null`, kurrë 0. Përgjigjet mbahen 60–300 sekonda; `fresh=1` pyet databazën më së shumti çdo 10 sekonda.

Rrugët e reja shtohen vetëm brenda `createAdminRouter`, pas `router.use(…requireAdmin…)`.

## Shpërndarja online

Serveri i shpërndan kartat menjëherë si më parë (të njëjtat karta, renditje dhe radhë; dealer-i 15, të tjerët 14).
`gameUpdate` ka tani edhe `deal: {n, introMs, elapsedMs}` gjatë kohës së përbashkët të animacionit
(`(lojtarë×14+1)×DEAL_STEP_MS + DEAL_TAIL_MS`, parazgjedhur 120 ms dhe 600 ms: 4,08 / 5,76 / 7,44 s për 2/3/4 lojtarë);
pas lëvizjes së parë ose pas kësaj kohe është `null`. Vetëm radha e parë e raundit (`scheduleAutoMove`) pret këtë kohë,
pastaj vlejnë kohët e zakonshme. `DEAL_STEP_MS=0` e çaktivizon. Faqet e vjetra e injorojnë fushën dhe luajnë si më parë.

## Mbyllja e sigurt

Në SIGTERM (deploy, rinisje) serveri nuk pranon më lidhje, lëvizje, dorëzime, dalje apo raunde të reja, dhe pret çdo ruajtje
të nisur: tarifat e dorëzimit, humbësit, fituesin, statistikat dhe historikun. Pastaj mbyllet (kod 0); pa punë të hapur, menjëherë.

- Pret më së shumti `SHUTDOWN_MS` (25000). Duhet të jetë nën kohën që jep Render (30 s). Çfarë mbetet raportohet `shutdown.unfinished` (kod 1).
- Raundi që po luhet anulohet (tavolinat janë vetëm në kujtesë): askush nuk paguan, nuk hyn në statistika/historik dhe lojtarët njoftohen (`gameEnded`).
  Tarifa e dorëzimit që databaza e ka konfirmuar kthehet një herë, me `op` të vetin `<dhoma>-<raundi>-r-<vendi>`. Nëse rezultati i saj është `unknown`, nuk kthehet asgjë: raport CRITICAL.
- Render duhet ta nisë me `node server.js` (si tani). Me `npm start` sinjali nuk arrin te serveri.
- Rrëzimi i menjëhershëm (SIGKILL, mungesë memorie, prishje e makinës) nuk mbulohet: çfarë databaza e ka marrë ruhet, pjesa tjetër humbet pa raport.
  P.sh. nëse ndodh pas humbësve dhe para fituesit, fituesi nuk paguhet. Asgjë nuk paguhet dy herë.

## Pagesa e raundit në një hap (`CHIPS_ATOMIC`)

E fikur, nëse mungon. Me `CHIPS_IDEMPOTENT=1` **dhe** `CHIPS_ATOMIC=1` (pas migrimeve `20261214120000` dhe `20261230120000` në repon e faqes)
i gjithë raundi (humbësit, ata që dolën, fituesi, statistikat, historiku) shkon te databaza si një thirrje e vetme, `settle_online_round`:
ose ruhet i plotë, ose aspak, edhe nëse serveri vritet në mes. Shumat dhe `op`-et janë të njëjta si në pagesën hap pas hapi.

- Përgjigje e humbur → e njëjta thirrje përsëritet; raundi ruhet një herë. Pa përgjigje fare → `chips.unknown` me `kind: round`.
- Funksioni mungon në databazë → raport `chips.config`, raundi paguhet hap pas hapi.
- Tarifa e dorëzimit merret si më parë, në çastin e dorëzimit.
- Testet: `tests/atomicRound.test.js`; me PostgreSQL të vërtetë: `ATOMIC_PG=… MACUNG_SUPABASE=../macung/supabase` (shih skedarin).

## Prova me dorë (lokale, pa llogari reale)

- **Historiku dhe statistikat:** `PGURL=postgres://postgres@localhost:5432/postgres MACUNG=../macung node tools/history/check.js` —
  raunde online me serverin e vërtetë në një PostgreSQL të përkohshëm: databaza, profili, historiku dhe paneli duhet të përputhen.
- **Ngarkesa:** `node tools/load/run.js --plan free|starter --players 100` — serveri me CPU dhe RAM të planit të Render-it
  (Linux me cgroup v1, si root), lojtarë dhe Supabase të rremë. Nis gjithmonë serverin e vet, kurrë atë LIVE.
- Në logs, `Game history: on` tregon se raundet ruhen; `OFF` se `GAME_HISTORY` nuk është saktësisht `1`.

## Testet

```bash
npm test
```

170 teste (~3–4 min). Nuk prekin databazën e prodhimit: përdorin Supabase të simuluar dhe nuk dërgojnë njoftime.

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
