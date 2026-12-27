import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as p from "../cli/webapp/pool.js";
import { fileStore, lines, readerOf, round, telegram } from "./run.js";

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const cfg = p.loadConfig(load("../cli/webapp/markets.json"));
const snap = load("../cli/testdata/snapshot.json"); // read from Base on 24 Dec 2026
const books = Object.fromEntries(cfg.markets.map((m) => [m.key, p.book(m, p.decodeMarket(snap[m.key].market), BigInt(snap[m.key].rate), BigInt(snap[m.key].target), BigInt(snap[m.key].price), snap.timestamp)]));
const none = Object.fromEntries(cfg.markets.map((m) => [m.key, { supplyShares: 0n, borrowShares: 0n, collateral: 0n }]));
const size = 5_000_000_000n;
const risky = { ...none, USDC: { supplyShares: 0n, borrowShares: p.toSharesDown(size, books.USDC.borrow, books.USDC.borrowShares), collateral: p.collateralFor(size, 80, books.USDC.price) } };
const A = "0xdA90000000000000000000000000000000008Ee9", B = "0x5A7300000000000000000000000000000000A27a";
const watch = (chat, address) => ({ chat, address, within: 15, levels: {}, pools: null, told: snap.timestamp, lost: null });
const file = () => path.join(mkdtempSync(path.join(tmpdir(), "watches-")), "deep", "watches.json");
const now = () => snap.timestamp;

test("watches survive a restart, and only their owner can read the file", async () => {
  const f = file(), one = fileStore(f);
  await one.put(watch(1, A));
  await one.put(watch(2, B));
  await one.put({ ...watch(1, A.toLowerCase()), within: 25 });
  await one.drop(2, B.toLowerCase());
  const again = fileStore(f);
  assert.deepEqual((await again.all()).map((w) => [w.chat, w.within]), [[1, 25]]);
  assert.equal(statSync(f).mode & 0o777, 0o600);
});

test("a damaged list stops the service instead of starting an empty one", () => {
  const f = path.join(mkdtempSync(path.join(tmpdir(), "watches-")), "w.json");
  writeFileSync(f, '[{"chat":1,"addr');
  assert.throws(() => fileStore(f), /can’t be read, so nothing was started/);
  assert.equal(readFileSync(f, "utf8"), '[{"chat":1,"addr', "it was overwritten");
});

test("a warning that couldn't be delivered is sent again, and one that was isn't", async () => {
  const store = fileStore(file()), sent = [];
  await store.put(watch(1, A));
  let broken = true;
  const go = () => round({ cfg, store, now, read: async (l) => ({ books, positions: l.map(() => risky) }), send: async (c, t) => { if (broken) throw new Error("network"); sent.push(t); } });
  assert.deepEqual([(await go()).failed, sent.length], [1, 0]);
  broken = false;
  assert.equal((await go()).said, 1);
  assert.equal((await go()).said, 0);
  assert.match(sent[0], /from liquidation/);
});

test("one person's trouble doesn't cost anyone else their warning", async () => {
  const store = fileStore(file()), sent = [];
  await store.put(watch(1, A));
  await store.put(watch(2, A));
  await store.put(watch(3, B));
  await round({ cfg, store, now, read: async (l) => ({ books, positions: l.map(() => risky) }), send: async (c) => { if (c === 1) throw Object.assign(new Error("blocked"), { gone: true }); sent.push(c); } });
  assert.deepEqual(sent, [2, 3]);
  assert.deepEqual((await store.all()).map((w) => w.chat), [2, 3], "someone who blocked the bot is still on file");
});

test("someone who stops while it's reading isn't written to or saved again", async () => {
  const store = fileStore(file()), sent = [];
  await store.put(watch(1, A));
  await round({ cfg, store, now, read: async (l) => (await store.forget(1), { books, positions: l.map(() => risky) }), send: async (c, t) => sent.push(t) });
  assert.equal(sent.length, 0);
  assert.equal((await store.all()).length, 0);
});

test("an address watched by many people is read once", async () => {
  const store = fileStore(file()); let asked;
  await store.put(watch(1, A));
  await store.put(watch(2, A.toLowerCase()));
  await round({ cfg, store, now, read: async (l) => ((asked = l), { books, positions: l.map(() => none) }), send: async () => {} });
  assert.deepEqual(asked, [A.toLowerCase()]);
});

test("Telegram asking to slow down is obeyed, and a blocked bot is told apart from a bad network", async () => {
  const replies = [{ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0.01 } }, { ok: true, result: 1 }];
  const seen = [];
  const bot = telegram("T", async (url, o) => (seen.push(JSON.parse(o.body)), { json: async () => replies.shift() }));
  await bot.send(1, "<b>hello</b> [x](y)");
  assert.equal(seen.length, 2);
  assert.equal(seen[1].parse_mode, undefined);
  const blocked = telegram("T", async () => ({ json: async () => ({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }) }));
  await assert.rejects(blocked.send(1, "x"), (e) => e.gone === true);
});

test("an endpoint stuck in the past is passed over, and if all are, nothing is read", async () => {
  const words = (...v) => "0x" + v.map((x) => BigInt(x).toString(16).padStart(64, "0")).join("");
  let clock = snap.timestamp;
  const real = globalThis.fetch;
  const asked = [];
  // Answers a multicall the way the chain does, from the snapshot, as of the time each endpoint is stuck at.
  globalThis.fetch = async (url, o) => {
    asked.push(url);
    const data = JSON.parse(o.body).params[0].data, b = data.slice(10), at = (i) => Number(BigInt("0x" + b.slice(i * 2, i * 2 + 64))), n = at(32), out = [];
    for (let i = 0; i < n; i++) {
      const t = 64 + at(64 + i * 32), to = "0x" + b.slice(t * 2 + 24, t * 2 + 64), q = t + at(t + 64), call = "0x" + b.slice((q + 32) * 2, (q + 32 + at(q)) * 2);
      const m = cfg.markets.find((x) => call.includes(x.id.slice(2)) || x.oracle.toLowerCase() === to) ?? cfg.markets[0];
      out.push(call.startsWith("0x0f28c97d") ? words(url.includes("stuck") ? clock - 600 : clock) : call.startsWith("0x5c60e39a") ? snap[m.key].market : call.startsWith("0xa035b1fe") ? words(BigInt(snap[m.key].price)) : call.startsWith("0x93c52062") ? words(0, 0, 0) : words(1_520_000_000n));
    }
    let off = n * 32; const heads = [], tuples = [];
    for (const r of out) { const h = r.slice(2), tup = words(1, 64, h.length / 2).slice(2) + h; heads.push(words(off).slice(2)); tuples.push(tup); off += tup.length / 2; }
    return { json: async () => ({ result: words(32, n) + heads.join("") + tuples.join("") }) };
  };
  try {
    const two = readerOf({ ...cfg, rpc: ["https://stuck.example", "https://good.example"] }, () => clock);
    assert.equal((await two([A, B])).positions.length, 2);
    assert.ok(asked.some((u) => u.includes("good")));
    await assert.rejects(readerOf({ ...cfg, rpc: ["https://stuck.example"] }, () => clock)([A]), /No endpoint gave a fresh answer/);
  } finally {
    globalThis.fetch = real;
  }
});

test("a full disk doesn't stop the warnings, and it shows", async () => {
  const inner = fileStore(file()), sent = [];
  for (const [chat, address] of [[1, A], [2, A], [3, B]]) await inner.put(watch(chat, address));
  const full = async () => { throw new Error("no space left on device"); };
  const store = { ...inner, put: full, forget: full };
  const r = await round({ cfg, store, now, pace: 0, read: async (l) => ({ now: snap.timestamp, books, positions: l.map(() => risky) }), send: async (c) => { if (c === 2) throw Object.assign(new Error("blocked"), { gone: true }); sent.push(c); } });
  assert.deepEqual(sent.sort(), [1, 3]);
  assert.equal(r.unsaved, true);
});

test("the nearest to liquidation hear first, and nobody waits for a stuck chat", async () => {
  const store = fileStore(file()), sent = [];
  await store.put(watch(1, A));
  await store.put(watch(2, B));
  const worse = { ...none, USDC: { ...risky.USDC, collateral: p.collateralFor(size, 85, books.USDC.price) } };
  let free;
  const stuck = new Promise((r) => (free = r));
  const running = round({ cfg, store, now, pace: 1, read: async (l) => ({ now: snap.timestamp, books, positions: l.map((a) => (a === B.toLowerCase() ? worse : risky)) }), send: async (c) => { sent.push(c); if (c === 2) await stuck; } });
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sent, [2, 1]);
  free();
  await running;
});

test("someone who stops while their warning is on its way stays stopped", async () => {
  const store = fileStore(file());
  await store.put(watch(1, A));
  await round({ cfg, store, now, pace: 0, read: async (l) => ({ now: snap.timestamp, books, positions: l.map(() => risky) }), send: async () => store.forget(1) });
  assert.equal((await store.all()).length, 0);
});

test("a stranger's flood is cut short and holds nobody up", async () => {
  const answered = [];
  let free;
  const slow = new Promise((r) => (free = r));
  const line = lines(async (u) => { if (u.message.chat.id === 666) await slow; answered.push(u.message.chat.id); });
  const flood = Array.from({ length: 500 }, () => line({ message: { chat: { id: 666 } } }));
  await line({ message: { chat: { id: 1 } } });
  assert.deepEqual(answered, [1]);
  free();
  await Promise.all(flood);
  assert.equal(answered.filter((c) => c === 666).length, 5);
});

test("an answer from before the last one heard isn't news", async () => {
  const store = fileStore(file()), sent = [];
  await store.put({ ...watch(1, A), pools: { USDC: [String(risky.USDC.borrowShares), String(risky.USDC.collateral)], EURC: ["0", "0"], BTC: ["0", "0"] }, levels: { USDC: 10 }, seen: snap.timestamp });
  await round({ cfg, store, now, pace: 0, read: async (l) => ({ now: snap.timestamp - 5, books, positions: l.map(() => none) }), send: async (c, t) => sent.push(t) });
  assert.deepEqual(sent, [], "told their loan was gone by an endpoint that was behind");
});
