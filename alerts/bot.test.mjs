import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as p from "../cli/webapp/pool.js";
import { MOST, answer } from "./bot.js";

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const cfg = p.loadConfig(load("../cli/webapp/markets.json"));
const snap = load("../cli/testdata/snapshot.json"); // read from Base on 24 Dec 2026
const books = Object.fromEntries(cfg.markets.map((m) => [m.key, p.book(m, p.decodeMarket(snap[m.key].market), BigInt(snap[m.key].rate), BigInt(snap[m.key].target), BigInt(snap[m.key].price), snap.timestamp)]));
const nothing = Object.fromEntries(cfg.markets.map((m) => [m.key, { supplyShares: 0n, borrowShares: 0n, collateral: 0n }]));
const A = "0xdA90000000000000000000000000000000008Ee9";

function talk(positions = nothing, { down = false } = {}) {
  const saved = new Map(), sent = [], key = (c, a) => `${c}:${a.toLowerCase()}`;
  const on = {
    cfg, site: "https://interest.fred.cash", now: () => snap.timestamp, pressed: async () => {},
    read: async (list) => { if (down) throw new Error("no"); return { books, positions: list.map(() => positions) }; },
    send: async (chat, text, buttons) => void sent.push({ chat, text, buttons }),
    store: {
      of: async (c) => [...saved.values()].filter((w) => w.chat === c),
      put: async (w) => void saved.set(key(w.chat, w.address), w),
      drop: async (c, a) => void saved.delete(key(c, a)),
      forget: async (c) => { for (const [k, w] of saved) if (w.chat === c) saved.delete(k); },
    },
  };
  const say = async (text, chat = 7) => (await answer({ message: { chat: { id: chat, type: "private" }, text } }, on), sent.splice(0));
  const press = async (data, chat = 7) => (await answer({ callback_query: { id: "1", data, message: { chat: { id: chat, type: "private" } } } }, on), sent.splice(0));
  return { on, saved, sent, say, press };
}
const owes = (ltv) => {
  const m = cfg.markets[0], size = 5_000_000_000n;
  return { ...nothing, USDC: { supplyShares: 0n, borrowShares: p.toSharesDown(size, books.USDC.borrow, books.USDC.borrowShares), collateral: p.collateralFor(size, ltv, books.USDC.price) } };
};

test("the link on the site starts watching in one tap", async () => {
  const t = talk(owes(50));
  const [first, ...rest] = await t.say("/start " + A);
  assert.match(first.text, /^I’m watching 0xdA90…8Ee9\.\n\nYou owe 5,000 USDC against 0\.2\d+ cbBTC\. BTC is \$48,\d+, and it’s liquidated if that falls 41%/);
  assert.match(first.text, /I’ll warn you when it’s 15% from liquidation/);
  assert.match(first.text, /never ask for a key, a recovery phrase or a signature/);
  assert.equal(rest.length, 0);
  assert.equal(t.saved.size, 1);
  assert.ok(("w:25:" + A).length <= 64 && A.length <= 64, "too long for Telegram");
});

test("a loan already in danger is warned about at once", async () => {
  const [, warning] = await talk(owes(80)).say(A);
  assert.match(warning.text, /is 6\.\d% from liquidation/);
});

test("an address pasted inside a link or a sentence works, and half an address or a hash doesn't", async () => {
  const t = talk();
  assert.match((await t.say(`https://interest.fred.cash/#position=${A}`))[0].text, /I’m watching/);
  assert.match((await t.say("0xdA9000000000"))[0].text, /isn’t a whole address/);
  assert.match((await t.say("0x" + "ab".repeat(32)))[0].text, /isn’t a whole address/);
  assert.equal(t.saved.size, 1);
});

test("the distance can be changed, and only to one on offer", async () => {
  const t = talk(owes(50));
  await t.say(A);
  assert.match((await t.press("w:25:" + A))[0].text, /is 25% from liquidation/);
  assert.equal([...t.saved.values()][0].within, 25);
  await t.press("w:99:" + A);
  assert.equal([...t.saved.values()][0].within, 25);
});

test("stopping forgets, and nobody can touch somebody else's", async () => {
  const t = talk(owes(50));
  await t.say(A, 7);
  await t.say(A, 8);
  await t.press("x:" + A, 9);
  await t.press("w:10:" + A, 9);
  assert.equal(t.saved.size, 2);
  assert.match((await t.say("/stop", 7))[0].text, /deleted everything/);
  assert.deepEqual([...t.saved.values()].map((w) => w.chat), [8]);
  await answer({ my_chat_member: { chat: { id: 8 }, new_chat_member: { status: "kicked" } } }, t.on);
  assert.equal(t.saved.size, 0);
});

test("with several addresses, stop asks which", async () => {
  const t = talk();
  for (let i = 0; i < MOST; i++) await t.say("0x" + String(i).repeat(40));
  assert.match((await t.say(A))[0].text, /that’s the most I can/);
  const [ask] = await t.say("/stop");
  assert.equal(ask.buttons.length, MOST + 1);
  await t.press(ask.buttons[2][0].callback_data);
  assert.equal(t.saved.size, MOST - 1);
  await t.press("x:all");
  assert.equal(t.saved.size, 0);
});

test("sending the same address twice doesn't watch it twice or reset the distance", async () => {
  const t = talk(owes(50));
  await t.say(A);
  await t.press("w:25:" + A);
  await t.say(A.toLowerCase());
  assert.equal(t.saved.size, 1);
  assert.equal([...t.saved.values()][0].within, 25);
});

test("if Base is down it still signs them up, and doesn't claim there's no loan", async () => {
  const t = talk(nothing, { down: true });
  const [m] = await t.say(A);
  assert.match(m.text, /Base isn’t answering/);
  assert.doesNotMatch(m.text, /no open loan/);
  assert.equal(t.saved.size, 1);
  assert.match((await t.say("/list"))[0].text, /Base isn’t answering/);
});

test("groups, channels and stickers are ignored", async () => {
  const t = talk();
  await answer({ message: { chat: { id: 1, type: "group" }, text: A } }, t.on);
  await answer({ message: { chat: { id: 1, type: "private" } } }, t.on);
  await answer({ edited_message: {} }, t.on);
  assert.equal(t.sent.length + t.saved.size, 0);
});

test("two addresses in one message are both watched", async () => {
  const t = talk(owes(50));
  assert.equal((await t.say(`${A}\n0x5A7300000000000000000000000000000000A27a and ${A.toLowerCase()}`)).length, 2);
  assert.equal(t.saved.size, 2);
});

test("a sign-up is on file before anything is sent, and a lost reply is made good", async () => {
  const t = talk(owes(80));
  t.on.send = async () => { throw new Error("timeout"); };
  await assert.rejects(t.say(A));
  const [w] = [...t.saved.values()];
  assert.deepEqual([w.levels, w.pools], [{}, {}], "marked as told, and they weren't");
});

test("what it says about privacy is what it does", async () => {
  const t = talk(owes(50));
  const [{ text }] = await t.say("/privacy");
  await t.say(A);
  assert.deepEqual(Object.keys([...t.saved.values()][0]).sort(), ["address", "chat", "levels", "lost", "pools", "seen", "told", "within"]);
  for (const said of [/it asks which one/, /chat number/, /addresses you send/, /how early/, /owed and held/, /last told you/, /Coinbase, Allnodes, Tenderly and dRPC/]) assert.match(text, said);
});
