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
| `chips.unpaid` | CRITICAL | fituesi nuk i mori chips (rregullim me dorë) |
| `chips.double` | CRITICAL | i njëjti raund paguhet 2 herë |
| `chips.negative` | CRITICAL | bilanc negativ |
| `game.stuck` | CRITICAL | raund pa lëvizje më gjatë se kohëmatësit + 30 s |
| `game.turn` | CRITICAL | radha s'i përket asnjë lojtari aktiv |
| `game.cards` | CRITICAL/ERROR | karta të dyfishuara / jo 106 karta |
| `server.crash`, `round.settle` | CRITICAL | gabim i pakapur / pagesa e raundit dështoi |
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
