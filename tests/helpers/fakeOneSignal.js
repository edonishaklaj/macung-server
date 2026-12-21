// Test only (node --require): OneSignal calls go to a local fake
// (ONESIGNAL_FAKE_URL) instead of api.onesignal.com. No real push is sent.
const real = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  const u = String(url);
  if (u.startsWith("https://api.onesignal.com/")) {
    if (!process.env.ONESIGNAL_FAKE_URL) return Promise.reject(new Error("no fake OneSignal"));
    return real(process.env.ONESIGNAL_FAKE_URL + u.slice("https://api.onesignal.com".length), opts);
  }
  return real(url, opts);
};
