// B9: only the game's own websites may open a connection from a browser.
// Browsers always send an Origin header; a request without one (curl, a
// server) is not a browser, so CORS doesn't apply to it anyway.
// Extra origins can be added in Render with ALLOWED_ORIGINS (comma separated).
const DEFAULT_ORIGINS = [
  "https://macung.com",
  "https://www.macung.com",
  "https://maqung.com",
  "https://www.maqung.com",
  "https://macung.vercel.app",
];
// Local development (vite) on this computer
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
// Vercel previews of the game (only this Vercel account's projects)
const PREVIEW = /^https:\/\/macung-[a-z0-9-]+-edonishaklaj-4318s-projects\.vercel\.app$/;

function allowedOrigins(env = process.env) {
  const extra = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  return new Set([...DEFAULT_ORIGINS, ...extra]);
}

function isAllowedOrigin(origin, list = allowedOrigins()) {
  if (!origin) return true;
  return list.has(origin) || LOCAL.test(origin) || PREVIEW.test(origin);
}

module.exports = { isAllowedOrigin, allowedOrigins, DEFAULT_ORIGINS };
