// Load test only: the real Kent/Maçung check runs (its CPU cost counts), then
// any 15 cards win, so that rounds end and are paid.
const Module = require("module");
const load = Module._load;
Module._load = function (request) {
  const m = load.apply(this, arguments);
  if (!/handCheck(\.js)?$/.test(request)) return m;
  return { ...m, isKent: (h) => { m.isKent(h); m.isMacung(h); return true; } };
};
