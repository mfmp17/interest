import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as p from "./webapp/pool.js";

const load = (f) => JSON.parse(readFileSync(new URL(f, import.meta.url)));
const cfg = p.loadConfig(load("./webapp/markets.json"));
const calldata = load("./testdata/calldata.json"); // made with Foundry's `cast calldata`
const snap = load("./testdata/snapshot.json"); // read from Base on 24 Dec 2026
const [USDC, EURC, BTC] = cfg.markets;
const WHO = "0x1111111111111111111111111111111111111111";
const at = (m, now = snap.timestamp) =>
  p.book(m, p.decodeMarket(snap[m.key].market), BigInt(snap[m.key].rate), BigInt(snap[m.key].target), BigInt(snap[m.key].price), now);
const YEAR = 31_536_000;
const near = (got, want, tol) => assert.ok(Math.abs(got - want) <= tol, `${got} is not within ${tol} of ${want}`);

test("calldata matches cast byte for byte", () => {
  assert.equal(p.write.approve(cfg.morpho, 123456n), calldata.approve);
  assert.equal(p.write.lend(USDC, 5_000_000_000n, WHO), calldata.lend);
  assert.equal(p.write.withdrawLent(USDC, 0n, 77n, WHO), calldata.withdrawLent);
  assert.equal(p.write.addCollateral(USDC, 20_740_000n, WHO), calldata.addCollateral);
  assert.equal(p.write.takeCollateral(USDC, 20_740_000n, WHO), calldata.takeCollateral);
  assert.equal(p.write.borrow(USDC, 5_000_000_000n, WHO), calldata.borrow);
  assert.equal(p.write.repay(USDC, 0n, 99n, WHO), calldata.repay);
  const m = { supply: 1n, supplyShares: 2n, borrow: 3n, borrowShares: 4n, lastUpdate: 5n, fee: 6n };
  assert.equal(p.read.rate(USDC, m), calldata.rate);
  assert.equal(
    p.encodeMulticall([
      { to: cfg.multicall, data: p.read.timestamp() },
      { to: USDC.loanToken.address, data: p.read.balance(WHO) },
    ]),
    calldata.multicall,
  );
});

test("the interface only knows BTC against a stablecoin, both ways", () => {
  assert.deepEqual(cfg.markets.map((m) => `${m.collateral}>${m.loan}`), ["BTC>USDC", "BTC>EURC", "USDC>BTC"]);
});

test("amounts round-trip, and ambiguous ones are refused", () => {
  assert.equal(p.parseAmount("0.2074", 8), 20_740_000n);
  assert.equal(p.parseAmount(".5", 6), 500_000n);
  assert.equal(p.parseAmount("5000", 6), 5_000_000_000n);
  assert.equal(p.parseAmount("", 6), 0n);
  for (const s of ["0.00000001", "1", "21000000", "1234.5678"]) assert.equal(p.toDecimal(p.parseAmount(s, 8), 8), s);
  assert.throws(() => p.parseAmount("1,5", 6), /Use a dot/);
  assert.throws(() => p.parseAmount("5,000", 6), /Use a dot/);
  assert.throws(() => p.parseAmount("1.0000001", 6), /too many decimals/);
  for (const s of ["-1", "1e6", "0x10", "abc", ".", "1.2.3"]) assert.throws(() => p.parseAmount(s, 6));
});

test("amounts are read the way people write them", () => {
  const money = { "5000": 5000, "5.000": 5000, "5,000": 5000, "5 000": 5000, "5\u202f000,50": 5000.5, "5.000,00": 5000, "5,000.00": 5000, "1.234.567,89": 1234567.89, "€5000": 5000, "$1,500.50": 1500.5, "0,5": 0.5, "0.125": 0.125, "12,5": 12.5, "1234,56": 1234.56, "": 0 };
  for (const [text, want] of Object.entries(money)) assert.equal(p.toNumber(p.readAmount(text, 6), 6), want, text);
  const btc = { "0,3": 0.3, "0.250": 0.25, "1,234": 1.234, ".5": 0.5, "0,00000001": 1e-8, "1.234,5": 1234.5 };
  for (const [text, want] of Object.entries(btc)) assert.equal(p.toNumber(p.readAmount(text, 8), 8), want, text);
  for (const s of ["-1", "1e6", "0x10", "abc", ".", ",", "1.2.3", "1,23.4", "12.34.567", "5000.00.00"]) assert.throws(() => p.readAmount(s, 8), undefined, s);
  for (const units of [1n, 20_740_000n, 123_456_789n, 2_100_000_000_000n]) assert.equal(p.readAmount(p.toDecimal(units, 8), 8), units);
});

test("the way back to a safer loan is enough, and no more than enough", () => {
  const b = at(USDC), debt = 8_348_000_000n, h = { debt, collateral: 20_740_000n };
  const { add, repay } = p.backTo(h, 50, b.price);
  assert.ok(add > 0n && repay > 0n);
  near(p.loanToValue(debt, h.collateral + add, b.price), 0.5, 1e-6);
  near(p.loanToValue(debt - repay, h.collateral, b.price), 0.5, 1e-6);
  assert.ok(p.loanToValue(debt, h.collateral + add, b.price) <= 0.5 && p.loanToValue(debt - repay, h.collateral, b.price) <= 0.5 + 1e-9);
  assert.deepEqual(p.backTo({ debt, collateral: 10n ** 9n }, 50, b.price), { add: 0n, repay: 0n });
});

test("past odds are read for the size asked about, or the next one up", () => {
  const history = load("./webapp/history.json");
  assert.deepEqual(p.pastOdds(history, USDC, 50), history.BTC[50]);
  assert.deepEqual(p.pastOdds(history, USDC, 50.05), history.BTC[50]); // what rounding up the collateral does to a 50% loan
  assert.deepEqual(p.pastOdds(history, USDC, 51), history.BTC[55]);
  assert.deepEqual(p.pastOdds(history, BTC, 3), history.USDC[10]);
  assert.deepEqual(p.pastOdds(history, EURC, 77), history.BTC[75]);
  for (const side of ["BTC", "USDC"]) for (const [, row] of Object.entries(history[side])) assert.ok(row[0] <= row[1] && row[1] <= row[2]);
  near(history.BTC[50][1], 0.11, 0.02);
});

test("the rate model gives the contract's own answers", () => {
  // borrowRateView averages the drift since the last touch, by Simpson's rule.
  for (const m of cfg.markets) {
    const raw = p.decodeMarket(snap[m.key].market);
    const start = Number(BigInt(snap[m.key].target)) / 1e18;
    const used = raw.supply ? Number(raw.borrow) / Number(raw.supply) : 0;
    const idle = snap.timestamp - Number(raw.lastUpdate);
    const average = (start + p.drift(start, used, idle) + 2 * p.drift(start, used, idle / 2)) / 4;
    near(p.curve(used, average) / (Number(BigInt(snap[m.key].rate)) / 1e18), 1, 1e-4);
  }
});

test("rates agree with the figures Morpho publishes", () => {
  // api.morpho.org, 24 Dec 2026: 4.9140% to borrow and 4.2890% to lend at 87.544% lent out.
  const used = 0.8754397821494385;
  const atTarget = Math.log1p(0.049140354971420455) / YEAR / p.curve(used, 1);
  const b = { supply: 10n ** 16n, borrow: 8_754_397_821_494_385n, fee: 0n, atTarget };
  near(p.rates(b).borrowApy, 0.0491404, 1e-6);
  near(p.rates(b).lendApy, 0.0428901, 1e-6);
  near(at(USDC).borrowApy, 0.0497, 0.001);
});

test("an idle market is quoted at today's rate, not its average since July", () => {
  near(at(BTC).borrowApy, 0.00025, 1e-5);
  assert.ok(Math.expm1((Number(BigInt(snap.BTC.rate)) / 1e18) * YEAR) > 10 * at(BTC).borrowApy);
});

test("a big loan in a small pool is quoted at the rate it causes", () => {
  const b = { supply: 100_000_000n, borrow: 0n, fee: 0n, atTarget: 0.04 / YEAR };
  near(p.rates(b).borrowApy, 0.01, 1e-3);
  near(p.rates(b, 90_000_000n).borrowApy, Math.expm1(0.04), 1e-6);
  near(p.rates(b, 100_000_000n).borrowApy, Math.expm1(0.16), 1e-6);
  assert.ok(p.rates(b, 50_000_000n, 100_000_000n).used === 0.25);
  // With everything lent out the rate at target grows e-fold every 7.3 days, up to 200%.
  near(p.drift(b.atTarget, 1, 7.3 * 86_400) / b.atTarget, Math.E, 1e-9);
  near(p.drift(b.atTarget, 1, YEAR) * YEAR, 2, 1e-9);
});

test("borrowing stops short of where the rate climbs by itself", () => {
  const b = at(USDC);
  assert.ok(b.room > 0n && b.room < b.free);
  near(Number(b.borrow + b.room) / Number(b.supply), 0.9, 1e-9);
  assert.equal(at(BTC).room, 900n); // of the 1000 units of dust that opened it
});

test("a pool already past 90% still takes ordinary loans", () => {
  const raw = p.decodeMarket(snap.USDC.market);
  const busy = p.book(USDC, { ...raw, borrow: (raw.supply * 95n) / 100n }, BigInt(snap.USDC.rate), BigInt(snap.USDC.target), BigInt(snap.USDC.price), Number(raw.lastUpdate));
  near(Number(busy.room) / Number(busy.supply), 0.005, 1e-9);
  const full = p.book(USDC, { ...raw, borrow: raw.supply - 7n }, BigInt(snap.USDC.rate), BigInt(snap.USDC.target), BigInt(snap.USDC.price), Number(raw.lastUpdate));
  assert.equal(full.room, 7n); // never more than there is
});

test("all three oracles agree on the price of BTC", () => {
  near(at(USDC).btc, 48_230, 1_000);
  near(at(BTC).btc, at(USDC).btc, at(USDC).btc * 0.002); // differs only by USDC's own drift from $1
  assert.ok(at(EURC).btc < at(USDC).btc);
});

test("a step counts as done only when the contract shows it", () => {
  const none = { allowance: 0n, supplyShares: 0n, borrowShares: 0n, collateral: 0n };
  const loan = { allowance: 5n, supplyShares: 7n, borrowShares: 9n, collateral: 100n };
  assert.ok(p.took({ allow: 5n }, none, loan) && !p.took({ allow: 6n }, none, loan));
  assert.ok(p.took({ collateral: 100n }, none, loan) && !p.took({ collateral: 101n }, none, loan));
  assert.ok(p.took({ collateral: -40n }, loan, { ...loan, collateral: 60n }) && !p.took({ collateral: -40n }, loan, loan));
  assert.ok(p.took({ borrow: 1n }, none, loan) && !p.took({ borrow: 1n }, loan, loan));
  assert.ok(p.took({ repay: 1n }, loan, { ...loan, borrowShares: 8n }) && !p.took({ repay: 1n }, loan, loan));
  assert.ok(p.took({ repay: null }, loan, { ...loan, borrowShares: 0n }) && !p.took({ repay: null }, loan, { ...loan, borrowShares: 1n }));
  assert.ok(p.took({ lend: 1n }, none, loan) && !p.took({ lend: 1n }, loan, loan));
  assert.ok(p.took({ withdraw: null }, loan, none) && !p.took({ withdraw: null }, loan, loan));
});

test("a liquidation is never mistaken for the customer's own step", () => {
  const loan = { allowance: 0n, supplyShares: 0n, borrowShares: 9n, collateral: 100n };
  assert.ok(!p.took({ repay: null }, loan, { ...loan, borrowShares: 0n, collateral: 40n }));
  assert.ok(!p.took({ repay: 1n }, loan, { ...loan, borrowShares: 3n, collateral: 40n }));
  assert.ok(!p.took({ collateral: -10n }, loan, { ...loan, borrowShares: 3n, collateral: 40n }));
  assert.ok(p.took({ repay: null }, loan, { ...loan, borrowShares: 0n }));
});

test("steps that add risk are measured against the whole position", () => {
  const b = at(USDC);
  const collateral = 100_000_000n;
  const half = BigInt(Math.floor(b.btc * 0.5 * 1e6));
  const pos = { supplyShares: 0n, borrowShares: p.toSharesDown(half, b.borrow, b.borrowShares), collateral };
  near(p.ltvAfter({ borrow: half / 2n }, USDC, pos, b), 0.75, 1e-4);
  near(p.ltvAfter({ collateral: -collateral / 4n }, USDC, pos, b), 0.6667, 1e-3);
  assert.equal(p.ltvAfter({ collateral: 1n }, USDC, pos, b), 0);
  assert.equal(p.ltvAfter({ repay: 1n }, USDC, pos, b), 0);
});

test("interest accrues between updates and goes to lenders", () => {
  const raw = p.decodeMarket(snap.USDC.market);
  const year = p.accrue(raw, BigInt(snap.USDC.rate), Number(raw.lastUpdate) + 31_536_000);
  near(Number(year.borrow - raw.borrow) / Number(raw.borrow), at(USDC).borrowApy, 1e-3);
  assert.equal(year.borrow - raw.borrow, year.supply - raw.supply);
  assert.equal(year.supplyShares, raw.supplyShares);
});

test("a protocol fee dilutes lenders rather than vanishing", () => {
  const raw = { ...p.decodeMarket(snap.USDC.market), fee: p.WAD / 10n };
  const t = p.accrue(raw, BigInt(snap.USDC.rate), Number(raw.lastUpdate) + 86_400);
  assert.ok(t.supplyShares > raw.supplyShares);
});

test("a 50% loan against BTC liquidates 42% lower", () => {
  const b = at(USDC);
  const debt = p.parseAmount("5000", 6);
  const collateral = p.collateralFor(debt, 50, b.price);
  const ltv = p.loanToValue(debt, collateral, b.price);
  assert.ok(ltv <= 0.5 && ltv > 0.4999);
  near(p.liquidationPrice(USDC, ltv, b.btc) / b.btc, 0.5 / 0.86, 1e-4);
});

test("a 50% loan of BTC liquidates 72% higher", () => {
  const b = at(BTC);
  const debt = p.parseAmount("0.1", 8);
  const collateral = p.collateralFor(debt, 50, b.price);
  near(p.toNumber(collateral, 6), 0.1 * b.btc * 2, 1);
  near(p.liquidationPrice(BTC, p.loanToValue(debt, collateral, b.price), b.btc) / b.btc, 0.86 / 0.5, 1e-3);
});

test("health reaches 1 exactly where the contract allows liquidation", () => {
  const b = at(USDC);
  const collateral = 100_000_000n; // 1 BTC
  const max = (((collateral * b.price) / 10n ** 36n) * BigInt(USDC.lltv)) / p.WAD;
  const shares = (max * (b.borrowShares + 1_000_000n)) / (b.borrow + 1n);
  const h = p.holdings(USDC, { supplyShares: 0n, borrowShares: shares, collateral }, b);
  near(h.health, 1, 1e-6);
  near(h.liquidation, b.btc, b.btc * 1e-5);
  near(p.penalty(USDC), 0.04384, 1e-4);
});

test("borrowing signs exact approvals, in order, only to the caller", () => {
  const steps = p.planBorrow(cfg, USDC, 20_740_000n, 5_000_000_000n, WHO, 0n);
  assert.deepEqual(steps.map((s) => s.say), [
    "Allow Morpho to move 0.2074 cbBTC, this once",
    "Put in 0.2074 cbBTC as collateral",
    "Borrow 5000 USDC",
  ]);
  assert.equal(steps[0].to, USDC.collateralToken.address);
  assert.equal(steps[0].data, p.write.approve(cfg.morpho, 20_740_000n));
  assert.ok(steps.slice(1).every((s) => s.to === cfg.morpho && s.data.includes(WHO.slice(2))));
  assert.equal(p.planBorrow(cfg, USDC, 20_740_000n, 5_000_000_000n, WHO, 20_740_000n).length, 2);
  assert.equal(p.planBorrow(cfg, USDC, 0n, 1n, WHO, 0n).length, 1);
});

test("repaying everything goes by shares, with room for interest", () => {
  const pos = { supplyShares: 0n, borrowShares: 99n, collateral: 0n };
  const [ok, repay] = p.planRepay(cfg, USDC, pos, 5_000_000_000n, null, WHO, 0n);
  assert.equal(ok.data, p.write.approve(cfg.morpho, 5_000_500_001n));
  assert.equal(repay.data, calldata.repay);
  const part = p.planRepay(cfg, USDC, pos, 5_000_000_000n, 1_000_000n, WHO, 0n);
  assert.equal(part[1].data, p.write.repay(USDC, 1_000_000n, 0n, WHO));
});

test("multicall replies and revert reasons decode", () => {
  const w = (n) => BigInt(n).toString(16).padStart(64, "0");
  const reply = "0x" + w(32) + w(2) + w(64) + w(192) + w(1) + w(64) + w(32) + w(7) + w(0) + w(64) + w(0);
  assert.deepEqual(p.decodeMulticall(reply), [{ ok: true, data: "0x" + w(7) }, { ok: false, data: "0x" }]);
  const text = Buffer.from("insufficient liquidity").toString("hex");
  assert.equal(p.revertReason("0x08c379a0" + w(32) + w(22) + text.padEnd(64, "0")), "insufficient liquidity");
  assert.equal(p.revertReason("0x"), null);
});

test("bad addresses and negative amounts never reach the wallet", () => {
  assert.throws(() => p.write.approve("0x1234", 1n), /Not an address/);
  assert.throws(() => p.write.approve(cfg.morpho, -1n), /out of range/);
});
