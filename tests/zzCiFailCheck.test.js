// Test i qëllimshëm që dështon — vetëm për të provuar CI-në (Pika 08). NUK bashkohet.
const test = require("node:test");
const assert = require("node:assert/strict");
test("CI provë: ky test dështon qëllimisht", () => assert.equal(1 + 1, 3));
