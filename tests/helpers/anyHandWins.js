// Test only (Pika 04, situation 15): loaded with --require so that any
// 15-card hand counts as Kent/Maçung. The real hand checks have their own
// tests; here only the timing of a win against a player leaving is tested.
const Module = require("module");
const load = Module._load;
Module._load = function (request, parent, isMain) {
  const m = load.apply(this, arguments);
  if (/handCheck(\.js)?$/.test(request)) return { ...m, isKent: () => true, isMacung: () => true };
  return m;
};
