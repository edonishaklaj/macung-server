const test = require("node:test");
const assert = require("node:assert");
const { isAllowedOrigin, allowedOrigins } = require("../origins");

test("game sites are allowed", () => {
  for (const o of ["https://macung.com", "https://www.macung.com", "https://macung.vercel.app"])
    assert.ok(isAllowedOrigin(o), o);
});
test("Vercel previews of this account are allowed, others not", () => {
  assert.ok(isAllowedOrigin("https://macung-git-claude-b8-room-co-5880a3-edonishaklaj-4318s-projects.vercel.app"));
  assert.ok(!isAllowedOrigin("https://macung-x-someone-else-projects.vercel.app"));
  assert.ok(!isAllowedOrigin("https://macung-x-edonishaklaj-4318s-projects.vercel.app.evil.com"));
});
test("other sites are refused", () => {
  for (const o of ["https://evil.com", "https://macung.com.evil.com", "http://macung.com", "https://xmacung.com", "null"])
    assert.ok(!isAllowedOrigin(o), o);
});
test("local development and non-browser clients are allowed", () => {
  assert.ok(isAllowedOrigin("http://localhost:5199"));
  assert.ok(isAllowedOrigin("http://127.0.0.1:5173"));
  assert.ok(isAllowedOrigin(undefined));
});
test("ALLOWED_ORIGINS adds origins", () => {
  const list = allowedOrigins({ ALLOWED_ORIGINS: "https://a.example, https://b.example" });
  assert.ok(isAllowedOrigin("https://b.example", list));
  assert.ok(!isAllowedOrigin("https://c.example", list));
});
