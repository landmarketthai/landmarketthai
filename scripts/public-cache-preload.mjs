// Loaded into the Next build/server by public-cache.integration.mjs. Routes the Neon HTTP driver and
// Neon Auth to local mocks, blocks every other network call, and lets the test advance the clock.
const { MOCK_ORIGIN } = process.env;
if (!MOCK_ORIGIN) throw new Error("MOCK_ORIGIN is required");

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return realFetch(input, init);
  if (url.pathname === "/sql") return realFetch(`${MOCK_ORIGIN}/sql`, init);
  if (url.hostname === "auth.mock.invalid") return realFetch(`${MOCK_ORIGIN}${url.pathname}${url.search}`, init);
  return Promise.reject(new Error(`Blocked network call to ${url.hostname}`));
};

let offset = 0;
const dateNow = Date.now.bind(Date);
const performanceNow = performance.now.bind(performance);
Date.now = () => dateNow() + offset;
performance.now = () => performanceNow() + offset;
process.on("message", (message) => {
  if (typeof message?.advanceMs !== "number") return;
  offset += message.advanceMs;
  process.send({ advanced: message.advanceMs });
});
