import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as p from "../cli/webapp/pool.js";
import { blind, look, loans } from "./rules.js";

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const cfg = p.loadConfig(load("../cli/webapp/markets.json"));
const snap = load("../cli/testdata/snapshot.json"); // read from Base on 24 Dec 2026
const SITE = "https://interest.fred.cash";
const WHO = "0xdA90000000000000000000000000000000008Ee9";
const T0 = snap.timestamp;

/** The real pools, with BTC moved to `btc` dollars. */
function booksAt(btc) {
  return Object.fromEntries(cfg.markets.map((m) => {
    const was = p.btcPrice(m, BigInt(snap[m.key].price));
    const now = p.btcPrice(cfg.markets[0], BigInt(snap.USDC.price));
    const k = btc / now, q = BigInt(snap[m.key].price);
    const price = m.collateral === "BTC" ? (q * BigInt(Math.round(k * 1e9))) / 1_000_000_000n : (q * 1_000_000_000n) / BigInt(Math.round(k * 1e9));
    assert.ok(was > 0);
    return [m.key, p.book(m, p.decodeMarket(snap[m.key].market), BigInt(snap[m.key].rate), BigInt(snap[m.key].target), price, T0)];
  }));
}
const none = () => Object.fromEntries(cfg.markets.map((m) => [m.key, { supplyShares: 0n, borrowShares: 0n, collateral: 0n }]));
/** A loan in one pool, opened at a share of its collateral when BTC is at `btc`. */
function owing(key, size, ltv, btc, into = none()) {
  const m = cfg.markets.find((x) => x.key === key), b = booksAt(btc)[key];
  into[key] = { supplyShares: 0n, borrowShares: p.toSharesDown(size, b.borrow, b.borrowShares), collateral: p.collateralFor(size, ltv, b.price) };
  return into;
}
const fresh = { chat: 1, address: WHO, within: 15, levels: {}, pools: null, told: T0, lost: null };
const usd = (n) => BigInt(n) * 1_000_000n;
/** Walks one watch through a list of [BTC price, positions, minutes later]. Returns what was said at each. */
function walk(steps, start = fresh) {
  let watch = start, now = T0;
  return steps.map(([btc, positions, minutes = 1]) => {
    now += minutes * 60;
    const { say, next } = look(cfg, watch, booksAt(btc), positions, now, SITE);
    watch = JSON.parse(JSON.stringify(next)); // as it comes back from storage
    return say;
  });
}

test("a loan is warned about at the chosen distance, then at 10, 5, 2 and 0, and no more often", () => {
  const loan = owing("USDC", usd(5000), 60, 50_000); // liquidated at 34,884
  const said = walk([[50_000, loan], [42_000, loan], [41_000, loan], [40_900, loan], [38_700, loan], [38_600, loan], [36_700, loan], [35_500, loan], [34_800, loan], [34_700, loan]]);
  assert.deepEqual(said.map((s) => s.length), [0, 0, 1, 0, 1, 0, 1, 1, 1, 0]);
  assert.match(said[2][0], /^0xdA90…8Ee9 is 14% from liquidation\.\n\nBTC is \$41,000\. If it falls to \$34,88\d, your BTC is sold to repay the loan, and you lose a further 4\.4%\.\n\nYou owe 5,000 USDC against 0\.1666\d+ cbBTC\. To bring it back to 50%, repay 1,58\d USDC or add 0\.07\d+ cbBTC\. Any less helps too:\nhttps:\/\/interest\.fred\.cash\/#position=0xdA9/);
  assert.match(said[6][0], /is 4\.9% from liquidation/, "rounded up, which promises more room than there is");
  assert.match(said[8][0], /can be liquidated right now/);
});

test("a price that sits on the line doesn't nag, and a real recovery is mentioned once", () => {
  const loan = owing("USDC", usd(5000), 60, 50_000);
  const said = walk([[41_000, loan], [41_200, loan], [40_900, loan], [41_300, loan], [40_950, loan], [43_500, loan], [44_000, loan], [41_000, loan]]);
  assert.deepEqual(said.map((s) => s.length), [1, 0, 0, 0, 0, 1, 0, 1]);
  assert.match(said[5][0], /is back to 19% from liquidation/);
});

test("after climbing part of the way back, the closer lines warn again", () => {
  const loan = owing("USDC", usd(5000), 60, 50_000);
  assert.deepEqual(walk([[36_600, loan], [39_800, loan], [38_600, loan], [36_600, loan]]).map((s) => s.length), [1, 0, 1, 1]);
});

test("BTC owed against dollars is warned about when BTC rises", () => {
  const loan = owing("BTC", 10_000_000n, 60, 50_000);
  const [quiet, said] = walk([[50_000, loan], [63_000, loan]]);
  assert.equal(quiet.length, 0);
  assert.match(said[0], /If it rises to \$71,6\d\d, your dollars are sold[^]*repay 0\.0\d+ cbBTC or add [\d,]+ USDC/);
});

test("a second loan can't hide behind the first", () => {
  const both = owing("EURC", usd(3000), 60, 50_000, owing("USDC", usd(5000), 66, 50_000));
  const said = walk([[44_500, both], [41_000, both]]);
  assert.match(said[0][0], /5,000 USDC/);
  assert.equal(said[0].length, 1);
  assert.ok(said[1].some((s) => /3,000 EURC/.test(s) && /€/.test(s)), "nothing about the euro loan");
});

test("close to the edge, it says so again every two hours", () => {
  const loan = owing("USDC", usd(5000), 60, 50_000);
  assert.deepEqual(walk([[36_500, loan], [36_500, loan, 60], [36_500, loan, 60], [36_500, loan, 30]]).map((s) => s.length), [1, 0, 1, 0]);
});

test("a liquidation is noticed, and a repayment isn't called one", () => {
  const loan = owing("USDC", usd(5000), 60, 50_000);
  const half = { ...loan, USDC: { ...loan.USDC, borrowShares: loan.USDC.borrowShares / 2n } };
  const cut = { ...loan, USDC: { ...half.USDC, collateral: (loan.USDC.collateral * 45n) / 100n } };
  assert.deepEqual(walk([[50_000, loan], [50_000, half]])[1], []);
  assert.match(walk([[50_000, loan], [50_000, cut]])[1][0], /got smaller, and so did its collateral\. If that wasn’t you, it was liquidated/);
  assert.match(walk([[50_000, loan], [50_000, none()]])[1].join(), /If that wasn’t you, it was liquidated/);
  assert.equal(walk([[50_000, loan], [50_000, none()]])[1].length, 1, "said twice");
  const repaid = { ...none(), USDC: { supplyShares: 0n, borrowShares: 0n, collateral: loan.USDC.collateral } };
  assert.match(walk([[50_000, loan], [50_000, repaid]])[1][0], /no open loan/);
});

test("someone who signs up before borrowing hears when the loan is seen", () => {
  const loan = owing("USDC", usd(5000), 50, 50_000);
  const said = walk([[50_000, none()], [50_000, loan]]);
  assert.equal(said[0].length, 0);
  assert.match(said[1][0], /I can see a loan at 0xdA90…8Ee9: 5,000 USDC against/);
});

test("once a week it shows it's still there", () => {
  const loan = owing("USDC", usd(5000), 50, 50_000);
  const said = walk([[50_000, loan], [50_000, loan, 6 * 1440], [50_000, loan, 1440], [50_000, loan, 1440]]);
  assert.deepEqual(said.map((s) => s.length), [0, 0, 1, 0]);
  assert.match(said[2][0], /^Still watching/);
});

test("when Base can't be read it says they aren't being watched, once, and again when they are", () => {
  const loan = owing("USDC", usd(5000), 50, 50_000);
  let watch = look(cfg, fresh, booksAt(50_000), loan, T0 + 60, SITE).next;
  const said = [];
  for (let minute = 2; minute <= 30; minute++) {
    const r = blind(watch, T0 + minute * 60, SITE);
    said.push(...r.say.map((text) => [minute, text]));
    watch = r.next;
  }
  assert.equal(said.length, 1);
  assert.equal(said[0][0], 12);
  assert.match(said[0][1], /for 10 minutes, so it isn’t being watched/);
  const back = look(cfg, watch, booksAt(50_000), loan, T0 + 31 * 60, SITE);
  assert.match(back.say[0], /^I can check your loans again\./);
  assert.equal(back.next.lost, null);
});

test("a short gap in the network, or an address with no loan, stays quiet", () => {
  const loan = owing("USDC", usd(5000), 50, 50_000);
  let watch = look(cfg, fresh, booksAt(50_000), loan, T0 + 60, SITE).next;
  for (let m = 2; m < 8; m++) watch = blind(watch, T0 + m * 60, SITE).next;
  assert.deepEqual(look(cfg, watch, booksAt(50_000), loan, T0 + 8 * 60, SITE).say, []);
  let idle = look(cfg, fresh, booksAt(50_000), none(), T0 + 60, SITE).next;
  for (let m = 2; m < 40; m++) { const r = blind(idle, T0 + m * 60, SITE); assert.deepEqual(r.say, []); idle = r.next; }
});

test("distances agree with the app's own numbers", () => {
  const books = booksAt(50_000), loan = owing("USDC", usd(5000), 50, 50_000);
  const [l] = loans(cfg, books, loan);
  const h = p.holdings(cfg.markets[0], loan.USDC, books.USDC);
  assert.ok(Math.abs(l.room - (1 - h.liquidation / books.USDC.btc) * 100) < 1e-9);
  assert.ok(Math.abs(l.room - (1 - 50 / 86) * 100) < 0.01);
});

test("a loan in a pool whose price can't be read is neither called closed nor forgotten", () => {
  const loan = owing("EURC", usd(3000), 60, 50_000);
  const dead = () => { const b = booksAt(41_000); delete b.EURC; return b; };
  let watch = look(cfg, fresh, booksAt(41_000), loan, T0 + 60, SITE).next;
  const level = watch.levels.EURC;
  assert.ok(level);
  const said = [];
  for (let m = 2; m <= 20; m++) { const r = look(cfg, watch, dead(), loan, T0 + m * 60, SITE); said.push(...r.say); watch = r.next; }
  assert.equal(said.length, 1);
  assert.match(said[0], /haven’t been able to read a price for your EURC loan/);
  assert.equal(watch.levels.EURC, level);
});

test("someone who signed up while Base was down is told what was found, loan or no loan", () => {
  const promised = { ...fresh, pools: {} };
  assert.match(look(cfg, promised, booksAt(50_000), none(), T0 + 60, SITE).say[0], /there’s no open loan there/);
  assert.match(look(cfg, promised, booksAt(50_000), owing("USDC", usd(5000), 50, 50_000), T0 + 60, SITE).say[0], /I can see a loan/);
});

test("what it says is enough really is enough", () => {
  const books = booksAt(41_000), loan = owing("USDC", usd(5000), 60, 50_000);
  const [text] = look(cfg, fresh, books, loan, T0 + 60, SITE).say;
  const [, repay, add] = text.match(/repay ([\d,]+) USDC or add ([\d.]+) cbBTC/);
  const { debt, collateral } = p.holdings(cfg.markets[0], loan.USDC, books.USDC);
  const units = p.parseAmount(repay.replace(",", ""), 6), more = p.parseAmount(add, 8);
  for (const ltv of [p.loanToValue(debt - units, collateral, books.USDC.price), p.loanToValue(debt, collateral + more, books.USDC.price)]) assert.ok(ltv <= 0.5 && ltv > 0.49, String(ltv));
});
