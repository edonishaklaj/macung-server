// The log says whether rounds are saved to the history (exactly GAME_HISTORY=1)
const test = require("node:test");
const assert = require("node:assert/strict");
const { harness, until } = require("./helpers/harness");

for (const [value, text] of [["1", "Game history: on"], ["true", "Game history: OFF (GAME_HISTORY is not 1)"], ["", "Game history: OFF (GAME_HISTORY is not 1)"]]) {
  test(`GAME_HISTORY="${value}" → ${text}`, async () => {
    const h = harness({ GAME_HISTORY: value });
    await h.start();
    try { await until(() => h.logs.some((l) => l.startsWith("Game history"))); assert.ok(h.logs.includes(text)); } finally { h.stop(); }
  });
}
