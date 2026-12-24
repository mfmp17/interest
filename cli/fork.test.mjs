// Runs the exact transactions the app asks people to sign against the real
// contracts, on a private copy of Base. Opt-in, because it needs one running:
//
//   anvil --fork-url https://mainnet.base.org --port 8555 --chain-id 8453 --auto-impersonate
//   FORK_RPC=http://127.0.0.1:8555 node --test fork.test.mjs
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as p from "./webapp/pool.js";

const URL_ = process.env.FORK_RPC;
const cfg = p.loadConfig(JSON.parse(readFileSync(new URL("./webapp/markets.json", import.meta.url))));
const [USDC, , BTC] = cfg.markets;
const opts = { skip: URL_ ? false : "set FORK_RPC to a local anvil fork" };

let id = 0;
async function rpc(method, ...params) {
  const r = await fetch(URL_, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const j = await r.json();
  if (j.error) throw Object.assign(new Error(j.error.message), { data: j.error.data });
  return j.result;
}
const call = (to, data, from) => rpc("eth_call", { to, data, from }, "latest");
const num = async (to, data) => BigInt(await call(to, data));
const balance = (token, who) => num(token.address, p.read.balance(who));

async function send(from, step) {
  const hash = await rpc("eth_sendTransaction", { from, to: step.to, data: step.data });
  const receipt = await rpc("eth_getTransactionReceipt", hash);
  assert.equal(receipt.status, "0x1", `${step.say} reverted`);
}
const run = async (from, steps) => {
  for (const s of steps) await send(from, s);
};

// cbBTC and USDC share Circle's token code, which keeps balances in slot 9.
async function give(token, who, amount) {
  const { execFileSync } = await import("node:child_process");
  const slot = execFileSync("cast", ["index", "address", who, "9"]).toString().trim();
  await rpc("anvil_setStorageAt", token.address, slot, "0x" + amount.toString(16).padStart(64, "0"));
  assert.equal(await balance(token, who), amount);
}

async function look(m, who) {
  const raw = p.decodeMarket(await call(cfg.morpho, p.read.market(m)));
  const rate = await num(m.irm, p.read.rate(m, raw));
  const target = await num(m.irm, p.read.target(m));
  const price = await num(m.oracle, p.read.price());
  const now = Number((await rpc("eth_getBlockByNumber", "latest", false)).timestamp);
  const pos = p.decodePosition(await call(cfg.morpho, p.read.position(m, who)));
  const b = p.book(m, raw, rate, target, price, now);
  return { b, pos, h: p.holdings(m, pos, b) };
}
const later = async (days) => {
  await rpc("evm_increaseTime", days * 86_400);
  await rpc("evm_mine");
};

const alice = "0xA11ce00000000000000000000000000000000001";
const bob = "0xb0b0000000000000000000000000000000000002";
const units = (s, t) => p.parseAmount(s, t.decimals);

before(async () => {
  if (!URL_) return;
  for (const who of [alice, bob]) await rpc("anvil_setBalance", who, "0x8ac7230489e80000");
});

test("borrow dollars against BTC, then close out with nothing left behind", opts, async () => {
  const { loanToken: usd, collateralToken: btc } = USDC;
  await give(btc, alice, units("0.5", btc));
  await give(usd, alice, units("1000", usd)); // to cover the interest later

  await run(alice, p.planBorrow(cfg, USDC, units("0.5", btc), units("10000", usd), alice, 0n));
  assert.equal(await balance(btc, alice), 0n);
  assert.equal(await balance(usd, alice), units("11000", usd));

  let { h, pos, b } = await look(USDC, alice);
  assert.equal(h.collateral, units("0.5", btc));
  assert.ok(h.debt >= units("10000", usd) && h.debt <= units("10000.01", usd));
  assert.ok(Math.abs(h.ltv - 10_000 / (0.5 * b.btc)) < 1e-4);

  await later(30);
  ({ h, pos, b } = await look(USDC, alice));
  const interest = p.toNumber(h.debt, 6) - 10_000;
  assert.ok(interest > 5 && interest < 200, `30 days of interest was ${interest}`);

  const allowance = await num(usd.address, p.read.allowance(alice, cfg.morpho));
  await run(alice, p.planRepay(cfg, USDC, pos, h.debt, null, alice, allowance));
  ({ h, pos } = await look(USDC, alice));
  assert.equal(pos.borrowShares, 0n);
  assert.equal(h.debt, 0n);

  await run(alice, p.planTakeCollateral(cfg, USDC, pos.collateral, alice));
  assert.equal(await balance(btc, alice), units("0.5", btc));
});

test("borrow BTC against dollars, once somebody has lent some", opts, async () => {
  const { loanToken: btc, collateralToken: usd } = BTC;
  await give(btc, bob, units("1", btc));
  await run(bob, p.planLend(cfg, BTC, units("1", btc), bob, 0n));

  await give(usd, alice, units("20000", usd));
  const btcBefore = await balance(btc, alice);
  await run(alice, p.planBorrow(cfg, BTC, units("20000", usd), units("0.2", btc), alice, 0n));
  assert.equal((await balance(btc, alice)) - btcBefore, units("0.2", btc));

  let { h, pos, b } = await look(BTC, alice);
  assert.ok(Math.abs(h.ltv - (0.2 * b.btc) / 20_000) < 2e-3, `ltv ${h.ltv}`);
  assert.ok(h.liquidation > b.btc, "a BTC debt is hurt by a rise, not a fall");

  await later(30);
  ({ h, pos } = await look(BTC, alice));
  await give(btc, alice, h.debt + 100_000n);
  await run(alice, p.planRepay(cfg, BTC, pos, h.debt, null, alice, 0n));
  ({ pos } = await look(BTC, alice));
  assert.equal(pos.borrowShares, 0n);
  await run(alice, p.planTakeCollateral(cfg, BTC, pos.collateral, alice));
  assert.equal(await balance(usd, alice), units("20000", usd));

  const lender = await look(BTC, bob);
  await run(bob, p.planWithdrawLent(cfg, BTC, lender.pos, null, bob));
  assert.ok((await balance(btc, bob)) >= units("1", btc) - 1n);
});

test("lending dollars earns what the page says it earns", opts, async () => {
  const usd = USDC.loanToken;
  await give(usd, bob, units("5000", usd));
  await run(bob, p.planLend(cfg, USDC, units("5000", usd), bob, 0n));
  const start = await look(USDC, bob);
  await later(30);
  const end = await look(USDC, bob);
  const earned = p.toNumber(end.h.lent - start.h.lent, 6) / 5000;
  const promised = Math.expm1(Math.log1p(start.b.lendApy) * (30 / 365));
  assert.ok(Math.abs(earned / promised - 1) < 0.25, `earned ${earned}, page said ${promised}`);
  await run(bob, p.planWithdrawLent(cfg, USDC, end.pos, null, bob));
  assert.ok((await balance(usd, bob)) > units("5000", usd));
  assert.equal((await look(USDC, bob)).pos.supplyShares, 0n);
});

test("the contract refuses unsafe or impossible loans, and we can say why", opts, async () => {
  const { loanToken: usd, collateralToken: btc } = USDC;
  await give(btc, alice, units("0.1", btc));
  await run(alice, p.planBorrow(cfg, USDC, units("0.1", btc), 0n, alice, 0n));
  const { b } = await look(USDC, alice);
  const tooMuch = BigInt(Math.floor(0.1 * b.btc * 0.87 * 1e6));
  await assert.rejects(call(cfg.morpho, p.write.borrow(USDC, tooMuch, alice), alice), (e) => p.revertReason(e.data) === "insufficient collateral");
  await assert.rejects(call(cfg.morpho, p.write.takeCollateral(USDC, units("0.2", btc), alice), alice));
  await run(alice, p.planTakeCollateral(cfg, USDC, units("0.1", btc), alice));

  await give(usd, alice, units("90000", usd));
  await run(alice, p.planBorrow(cfg, BTC, units("90000", usd), 0n, alice, 0n));
  await assert.rejects(call(cfg.morpho, p.write.borrow(BTC, units("0.5", btc), alice), alice), (e) => p.revertReason(e.data) === "insufficient liquidity");
});
