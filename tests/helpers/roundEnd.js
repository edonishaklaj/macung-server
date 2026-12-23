// One round with every way of losing, up to the winning move (server started with
// helpers/anyHandWins.js).
const { until, cur, move } = require("./harness");

// Table 1 (surrender 50, Kent 100), 4 accounts: one surrenders, one leaves,
// one wins with Kent, the dealer loses → the winner gets 50 + 100 + 100.
async function upToWin(h) {
  const ps = await h.table(4, 1);
  const dealer = cur(ps);
  await move(ps);
  const quitter = cur(ps, dealer);
  quitter.s.emit("surrender", { code: quitter.code });
  await until(() => dealer.saw("playerSurrendered").length === 1 && cur(ps, dealer) !== quitter);
  const leaver = cur(ps, dealer);
  leaver.leave();
  await until(() => dealer.saw("playerLeft").length === 1 && cur(ps, dealer) !== leaver);
  const winner = cur(ps, dealer);
  winner.s.emit("drawDeck", { code: winner.code });
  await until(() => winner.state.phase === "discard");
  return { ps, dealer, quitter, leaver, winner, win: () => winner.s.emit("finishGame", { code: winner.code, type: "kent" }) };
}
module.exports = { upToWin };
