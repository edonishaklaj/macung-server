# Monitorimi i gabimeve (Pika 09)

Pa shërbime të reja dhe pa kosto: çdo gabim shkruhet si **një rresht në Logs të Render** (`macung-server`).
Gabimet e shfletuesit dërgohen te serveri (`POST /client-errors`) dhe shkruhen në të njëjtin vend.

## Si duket një raport
```
[MONITOR] {"t":"2026-12-14T14:22:05Z","level":"CRITICAL","cat":"chips.unpaid","msg":"UNPAID: …","user":"u11e594f48195","due":100,"room":"r91717fd9","round":3,"v":"1.0.0+abc1234","count":1}
```
- `level`: **CRITICAL** (chips të humbura/dyfishuara, lojë e bllokuar, server që bie, raund i humbur) · **ERROR** (diçka nuk funksionoi) · **WARNING** (e përkohshme / e pazakontë).
- `cat`: kategoria (tabela poshtë). Nga shfletuesi fillon me `client.` dhe ka `"src":"client"`.
- `count`: herë që ka ndodhur. I njëjti gabim (nivel + kategori + tekst + dhomë + llogari + raund) shkruhet 1 herë në 10 min; përsëritjet shkruhen si një rresht `"repeated":true` me numrin.
- `room`: kod i shkurtër i dhomës (jo kodi i vërtetë; ndryshon në çdo rinisje të serverit).
- `user`: `u` + 12 shkronjat e para të `sha256(id e llogarisë)`. Gjetja e llogarisë (vetëm pronari, në Supabase SQL):
  `select id from auth.users where left(encode(sha256(id::text::bytea),'hex'),12) = '11e594f48195';`

## Ku i shoh
Render → `macung-server` → **Logs** → kërko:
- `[MONITOR]` → të gjitha · `"level":"CRITICAL"` → vetëm kritiket · `"cat":"chips.` → chips · `client.` → shfletuesi · `"repeated":true` → gabimet e përsëritura.

Render i ruan logjet për kohë të kufizuar (sipas planit; në planin aktual rreth 7 ditë). Lojtarët nuk kanë qasje.

## Claude Code dhe Codex
- Me Render MCP: `list_logs` me `resource=["srv-d7had0gsfn5c73eqpufg"]`, `text=["[MONITOR]"]` (ose `["*CRITICAL*"]`).
- Ose kërkoji pronarit eksportin e Logs nga Render.
- Testet: `node --test tests/monitor.test.js` (server), `node --test tests/monitor.test.mjs` (frontend).

## Kategoritë
| Kategoria | Nivel | Kur |
|---|---|---|
| `chips.unpaid` | CRITICAL | fituesi **me siguri** nuk i mori chips (`result: failed`) → rregullim me dorë **një herë** |
| `chips.unknown` | CRITICAL | pagesa (`kind: credit`) ose tërheqja (`kind: debit`) **mund** të jetë ruajtur → **mos e rregullo** pa kontrolluar `op` në databazë |
| `chips.not_charged` | ERROR | humbësit me siguri nuk iu morën chips (databaza refuzoi) |
| `chips.unknown` + `kind: round` | CRITICAL | (`CHIPS_ATOMIC=1`) raundi u ruajt i plotë ose aspak: shih `online_round_settlements` me `round_id` = `op` |
| `chips.config` | CRITICAL/ERROR | `CHIPS_ATOMIC=1` pa migrimin ose pa `CHIPS_IDEMPOTENT=1` → raundet paguhen hap pas hapi |
| `chips.double` | CRITICAL | u tentua të paguhej i njëjti raund 2 herë — e dyta u ndal |
| `chips.negative` | CRITICAL | bilanc negativ |
| `game.stuck` | CRITICAL | raund pa lëvizje më gjatë se kohëmatësit + 30 s |
| `game.turn` | CRITICAL | radha s'i përket asnjë lojtari aktiv |
| `game.cards` | CRITICAL/ERROR | karta të dyfishuara / jo 106 karta |
| `server.crash`, `round.settle` | CRITICAL | gabim i pakapur / pagesa e raundit dështoi |
| `shutdown.unfinished` | CRITICAL | serveri u mbyll para se kjo ruajtje të konfirmohej (`kind`: debit, credit, refund, stats, history, round) → kontrollo `op` në databazë para çdo rregullimi |
| `shutdown.round` | WARNING/CRITICAL | raund i anuluar nga mbyllja. WARNING = asnjë chip s'lëvizi ose tarifa e dorëzimit u kthye (`amount`, `op`); CRITICAL = tarifa ose kthimi i saj është i pasigurt/dështoi → kontrollo `op` para çdo rregullimi |
| `game.hand`, `game.players`, `game.seats` | ERROR | dorë jo 14/15, >4 lojtarë, i njëjti vend |
| `db.rpc`, `auth.verify`, `stats.save` | ERROR | databaza nuk ruajti / nuk u arrit |
| `room.create`, `room.join`, `round.deal`, `round.start`, `round.end`, `game.move`, `reconnect` | ERROR | gabim brenda një veprimi të lojës |
| `db.retry`, `reconnect.repeated`, `socket.connect`, `sync.hand`, `push`, `game.discards` | WARNING | e përkohshme / e pazakontë |
| `client.js`, `client.promise`, `client.react`, `client.whitescreen`, `client.load`, `client.pwa.sw` | ERROR/CRITICAL | gabime në shfletues |
| `client.socket.connect`, `client.reconnect.*`, `client.supabase.*`, `client.auth.*`, `client.sync.*` | ERROR/WARNING | lidhja, Supabase, kyçja, mospërputhje me serverin |

Një shkëputje e vetme e internetit **nuk** raportohet. Raportohen vetëm: 4 shkëputje në 10 min, rilidhje > 30 s, pa rilidhje pas 60 s me internet aktiv, vendi i humbur.

## Privatësia dhe kufijtë
- Nuk shkruhen: fjalëkalime, email, tokena (access/rejoin), API keys, service_role, kode dhomash, karta, emra, mesazhe. Teksti pastrohet (email, JWT, UUID, vargje të gjata, parametra URL) dhe lejohen vetëm fusha teknike.
- Server: max 60 rreshta/min. `/client-errors`: vetëm nga faqet e lojës, 16 KB, 10 raporte/kërkesë, 30 kërkesa/10 min për adresë (adresa nuk shkruhet).
- Shfletuesi: max 30 gabime të ndryshme për hapje faqeje, një dërgim çdo 30 s vetëm kur ka diçka të re.
- Monitorimi vetëm raporton; nuk ndryshon lojën. Nëse dështon, loja vazhdon.

## Korrigjimi 01 – pagesat e dyshimta

- `UNPAID` = asgjë nuk u ruajt (përgjigje 4xx ose serveri s'u arrit). Rregullohet me dorë një herë.
- `UNKNOWN` = përgjigja humbi (5xx, timeout, lidhje e ndërprerë). Serveri **nuk e përsërit** me funksionet e vjetra.
  Kontrollo bilancin / `online_chip_ops` (me migrimin) para çdo rregullimi.
- Çdo hap ka `op` (`<dhoma>-<raundi>-<lloji>-<vendi>`; s=dorëzim, l=humbës, x=doli, w=fitues, r=kthim i tarifës, t=statistika).
- Me migrimin `20261214120000_chips_idempotency.sql` + `CHIPS_IDEMPOTENT=1`, databaza e ruan çdo `op` një herë,
  prandaj serveri përsërit me siguri edhe rastet e panjohura.
