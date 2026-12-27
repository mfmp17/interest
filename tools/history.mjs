// How often a loan of each size would have been liquidated, had it been opened
// on any day since 2020 and left alone. Prices are Coinbase's daily BTC-USD.
//   node tools/history.mjs > cli/webapp/history.json
const DAY = 86_400_000, FROM = Date.UTC(2020, 0, 1), TO = Math.floor(Date.now() / DAY) * DAY;
const LIMIT = 0.86, WINDOWS = [30, 90, 365];
const days = new Map();
const chunks = [];
for (let t = FROM; t < TO; t += 300 * DAY) chunks.push([t, Math.min(t + 299 * DAY, TO - DAY)]);
await Promise.all(chunks.map(async ([a, b], i) => {
  await new Promise((r) => setTimeout(r, i * 150));
  const url = `https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=${new Date(a).toISOString()}&end=${new Date(b).toISOString()}`;
  const rows = await (await fetch(url, { headers: { "user-agent": "node" } })).json();
  if (!Array.isArray(rows)) throw new Error(JSON.stringify(rows));
  for (const [t, low, high, open] of rows) days.set(t * 1000, { low, high, open });
}));
const list = [...days.keys()].sort((a, b) => a - b).map((t) => days.get(t));
const wanted = (TO - FROM) / DAY;
if (list.length !== wanted) throw new Error(`${list.length} days of prices, and there should be ${wanted}`);

/** Share of start days on which the price got to the limit within `window` days. */
function share(ltv, window, against) {
  let hit = 0, n = 0;
  for (let i = 0; i + window <= list.length; i++) {
    n++;
    const line = against === "BTC" ? (list[i].open * ltv) / LIMIT : (list[i].open * LIMIT) / ltv;
    for (let k = i; k < i + window; k++) if (against === "BTC" ? list[k].low <= line : list[k].high >= line) { hit++; break; }
  }
  return Math.round((hit / n) * 1000) / 1000;
}
const table = (against) => Object.fromEntries(Array.from({ length: 14 }, (_, i) => 10 + i * 5).map((l) => [l, WINDOWS.map((w) => share(l / 100, w, against))]));
console.log(JSON.stringify({ from: "2020-01-01", to: new Date(TO - DAY).toISOString().slice(0, 10), windows: WINDOWS, BTC: table("BTC"), USDC: table("USDC") }).replace(/("(?:BTC|USDC)":\{|\],)/g, "$1\n"));
