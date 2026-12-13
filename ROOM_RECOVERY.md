# Rikthimi i raundit aktiv

Vetëm për një proces Node me disk privat të përhershëm. Pa ROOM_STATE_DIR
serveri vazhdon si më parë. Mos përdor dosjen e publikuar të aplikacionit.
Në Render verifiko montimin para aktivizimit, p.sh. në /var/data vendos
ROOM_STATE_DIR=/var/data/macung-rooms. Aktivizimi i parë nuk mund të
shpëtojë dhomat e nisura para instalimit. Publiko kur s’ka lojëra aktive.
Mos ekzekuto dy versione mbi të njëjtën dosje.

Serveri ruan një skedar për raund aktiv. Përmban karta dhe identifikues,
prandaj kufizo qasjen te procesi i serverit. Tokenët ruhen vetëm si hash.
Rinisja lexon kopje deri 10 minuta të vjetra. Klientët duhet të kenë
ende tokenin e rilidhjes. Afati i kthimit është RECONNECT_GRACE_MS (60 s).
Radha merr një kohëmatës të ri. Dhomat para nisjes dhe ekranet e
rezultateve nuk rikthehen. Gjatë debitimit dhe mbylljes së raundit,
kopja hiqet para veprimeve të llogarisë për të shmangur pagesën dy herë.
Ndërprerjet gjatë këtyre veprimeve kërkojnë verifikim të veçantë.
Shkrimi është sinkron. Mat vonesën me ngarkesë para zgjerimit.

Prova lokale pa llogari reale: node --test tests/restart.test.js
