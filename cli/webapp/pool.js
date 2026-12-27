// Everything here is pure: amounts, market maths and the exact bytes a wallet
// is asked to sign. No network, no page, no dependencies, so it can be read in
// one sitting and tested on its own (../pool.test.mjs).

export const WAD = 10n ** 18n;
const ORACLE_SCALE = 10n ** 36n;
const YEAR = 31_536_000;

// Morpho adds these when it converts shares, so a first depositor can't skew
// the price. The numbers must match the contract or "repay all" leaves dust.
const VIRTUAL_SHARES = 10n ** 6n;
const VIRTUAL_ASSETS = 1n;

export const MAX_LTV = 75; // percent. Liquidation is at 86, so this leaves room.
export const DEFAULT_LTV = 50;

// ---- amounts ----------------------------------------------------------------

/** "0.25" to base units. Refuses anything ambiguous instead of guessing. */
export function parseAmount(text, decimals) {
  const s = String(text).trim();
  if (s === "") return 0n;
  if (s.includes(",")) throw new Error("Use a dot for decimals and no thousands separators, like 1500.50.");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) throw new Error("Enter a number, like 0.25.");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`That has too many decimals. The most is ${decimals}.`);
  return BigInt((whole || "0") + frac.padEnd(decimals, "0"));
}

/** Amounts the way people write them: 0,3 and 5.000,00 and 5 000, as well as 5000.50. */
export function readAmount(text, decimals) {
  const s = String(text).replace(/[\s\u00a0\u202f€$]/g, "");
  if (/^\d*$/.test(s)) return parseAmount(s, decimals);
  // Nobody writes money to three places, so 5.000 and 5,000 are five thousand. BTC is, so 1.234 and 0,250 stay as they are.
  const thousands = decimals === 6 && /^[1-9]\d{0,2}[.,]\d{3}$/.test(s);
  if (/^\d*[.,]\d*$/.test(s) && !thousands) return parseAmount(s.replace(",", "."), decimals);
  const [, whole, mark, frac] = s.match(/^(\d{1,3}(?:([.,])\d{3})(?:\2\d{3})*)(?:(?!\2)[.,](\d*))?$/) ?? [];
  if (!whole) throw new Error("Enter a number, like 0.25 or 0,25.");
  return parseAmount(whole.replaceAll(mark, "") + (frac === undefined ? "" : "." + frac), decimals);
}

/** Base units to a plain decimal string that parseAmount reads back exactly. */
export function toDecimal(units, decimals) {
  const s = units.toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  // A fourth place, because readAmount takes 123.456 dollars for thousands.
  return s.slice(0, -decimals) + (frac && "." + frac + (decimals === 6 && frac.length === 3 ? "0" : ""));
}

export const toNumber = (units, decimals) => Number(units) / 10 ** decimals;

const mulDivDown = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => (a * b + d - 1n) / d;

// ---- market state -----------------------------------------------------------

export const words = (hex) => (hex.slice(2).match(/.{64}/g) || []).map((w) => BigInt("0x" + w));

export function decodeMarket(hex) {
  const w = words(hex);
  if (w.length < 6) throw new Error("Unexpected market data from the network.");
  return { supply: w[0], supplyShares: w[1], borrow: w[2], borrowShares: w[3], lastUpdate: w[4], fee: w[5] };
}

export function decodePosition(hex) {
  const w = words(hex);
  if (w.length < 3) throw new Error("Unexpected position data from the network.");
  return { supplyShares: w[0], borrowShares: w[1], collateral: w[2] };
}

/** Totals as of `now`. The contract only books interest when someone touches the market. */
export function accrue(m, rate, now) {
  const elapsed = BigInt(now) - m.lastUpdate;
  if (elapsed <= 0n || m.borrow === 0n) return { ...m };
  const x = rate * elapsed;
  const x2 = mulDivDown(x, x, 2n * WAD);
  const x3 = mulDivDown(x2, x, 3n * WAD);
  const interest = mulDivDown(m.borrow, x + x2 + x3, WAD);
  const supply = m.supply + interest;
  let supplyShares = m.supplyShares;
  if (m.fee > 0n) {
    const feeAssets = mulDivDown(interest, m.fee, WAD);
    supplyShares += toSharesDown(feeAssets, supply - feeAssets, supplyShares);
  }
  return { ...m, supply, supplyShares, borrow: m.borrow + interest, lastUpdate: BigInt(now) };
}

export const toSharesDown = (assets, total, shares) => mulDivDown(assets, shares + VIRTUAL_SHARES, total + VIRTUAL_ASSETS);
export const toAssetsDown = (s, total, shares) => mulDivDown(s, total + VIRTUAL_ASSETS, shares + VIRTUAL_SHARES);
export const toAssetsUp = (s, total, shares) => mulDivUp(s, total + VIRTUAL_ASSETS, shares + VIRTUAL_SHARES);

// Morpho aims to keep 90% of each pool out on loan. Below that the rate drifts
// down, and above it the rate climbs a little every hour, whether or not anyone
// else borrows. These are the contract's constants, and the tests hold this
// model to the contract's own answers.
const TARGET = 0.9;
const STEEPNESS = 4;
const SPEED = 50 / YEAR;
const [SLOWEST, FASTEST] = [0.001 / YEAR, 2 / YEAR];

const offTarget = (used) => (used > TARGET ? (used - TARGET) / (1 - TARGET) : (used - TARGET) / TARGET);

/** The rate per second when this much of the pool is out, given the rate at target. */
export function curve(used, atTarget) {
  const off = offTarget(used);
  return atTarget * (1 + (off < 0 ? 1 - 1 / STEEPNESS : STEEPNESS - 1) * off);
}

/** Where the rate at target gets to after `seconds` with this much of the pool out. */
export const drift = (atTarget, used, seconds) =>
  Math.min(FASTEST, Math.max(SLOWEST, atTarget * Math.exp(SPEED * offTarget(used) * seconds)));

const usedAfter = (b, borrowed, lent) => {
  const supply = Number(b.supply + lent);
  return supply > 0 ? Math.min(1, Number(b.borrow + borrowed) / supply) : 0;
};

/** Yearly rates once `borrowed` more is out and `lent` more is in. A big loan in a small pool moves its own rate. */
export function rates(b, borrowed = 0n, lent = 0n) {
  const used = usedAfter(b, borrowed, lent);
  const yearly = curve(used, b.atTarget) * YEAR;
  return { used, borrowApy: Math.expm1(yearly), lendApy: Math.expm1(yearly * used * (1 - Number(b.fee) / 1e18)) };
}

/**
 * What a person needs to know about one side of the pool. `rate` is the
 * contract's average since the market was last touched, which is right for
 * booking interest and wrong to quote: on an idle market it's months out of date.
 */
export function book(market, raw, rate, target, price, now) {
  const t = accrue(raw, rate, now);
  const idle = Math.max(0, now - Number(raw.lastUpdate));
  const before = raw.supply > 0n ? Number(raw.borrow) / Number(raw.supply) : 0;
  const b = {
    ...t,
    price,
    atTarget: drift(Number(target) / 1e18, before, idle),
    free: t.supply > t.borrow ? t.supply - t.borrow : 0n, // what lenders can take out
    btc: btcPrice(market, price),
  };
  // What one loan can take: up to where the rate starts to climb on its own, or
  // half a percent of the pool if it's already past that. So nobody empties a
  // small pool into a runaway rate, and a big one never turns away a normal loan.
  const steady = (t.supply * 9n) / 10n;
  const most = [steady > t.borrow ? steady - t.borrow : 0n, t.supply / 200n].reduce((x, y) => (x > y ? x : y));
  b.room = most < b.free ? most : b.free;
  return { ...b, ...rates(b) };
}

/** Price of one BTC in the market's stablecoin, from that market's own oracle. */
export function btcPrice(market, price) {
  const perUnit = (Number(price) / 1e36) * 10 ** (market.collateralToken.decimals - market.loanToken.decimals);
  return market.collateral === "BTC" ? perUnit : 1 / perUnit;
}

export const lltv = (market) => Number(BigInt(market.lltv)) / 1e18;

/** What a liquidator takes on top of the debt: Morpho's fixed formula. */
export const penalty = (market) => Math.min(0.15, 1 / (1 - 0.3 * (1 - lltv(market))) - 1);

/** Loan as a fraction of collateral value. */
export function loanToValue(debt, collateral, price) {
  if (debt === 0n) return 0;
  const value = mulDivDown(collateral, price, ORACLE_SCALE);
  return value === 0n ? Infinity : Number(debt) / Number(value);
}

/** Collateral for a given loan and LTV in percent, rounded up so the loan never opens above it. */
export function collateralFor(debt, ltvPercent, price) {
  const bps = BigInt(Math.round(ltvPercent * 100));
  if (bps <= 0n || price === 0n) return 0n;
  return mulDivUp(mulDivUp(debt, 10_000n, bps), ORACLE_SCALE, price);
}

/** The BTC price at which the loan can be liquidated. Falls hurt BTC collateral; rises hurt a BTC debt. */
export function liquidationPrice(market, ltv, btc) {
  if (ltv === 0) return null;
  return market.collateral === "BTC" ? (btc * ltv) / lltv(market) : (btc * lltv(market)) / ltv;
}

/** What brings a loan back to a share of its collateral: collateral to add, or debt to repay. */
export function backTo(h, ltvPercent, price) {
  const needed = collateralFor(h.debt, ltvPercent, price);
  const most = (mulDivDown(h.collateral, price, ORACLE_SCALE) * BigInt(Math.round(ltvPercent * 100))) / 10_000n;
  return { add: needed > h.collateral ? needed - h.collateral : 0n, repay: h.debt > most ? h.debt - most : 0n };
}

/** How often a loan this size, opened on any day since 2020 and left alone, would have been liquidated within each window. */
export const pastOdds = (history, market, ltvPercent) => history[market.collateral][Math.min(75, Math.max(10, Math.ceil(ltvPercent / 5 - 0.02) * 5))];

export function holdings(market, pos, b) {
  const debt = toAssetsUp(pos.borrowShares, b.borrow, b.borrowShares);
  const lent = toAssetsDown(pos.supplyShares, b.supply, b.supplyShares);
  const maxDebt = mulDivDown(mulDivDown(pos.collateral, b.price, ORACLE_SCALE), BigInt(market.lltv), WAD);
  const ltv = loanToValue(debt, pos.collateral, b.price);
  return {
    debt,
    lent,
    collateral: pos.collateral,
    ltv,
    health: debt === 0n ? Infinity : Number(maxDebt) / Number(debt),
    liquidation: liquidationPrice(market, ltv, b.btc),
  };
}

// ---- calldata ---------------------------------------------------------------

function word(v) {
  const n = BigInt(v);
  if (n < 0n || n >> 256n) throw new RangeError("Number out of range.");
  return n.toString(16).padStart(64, "0");
}

export const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** The address in whatever was pasted, such as a link to a block explorer. Not the start of a transaction hash. */
export const findAddress = (text) => String(text).match(/0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/)?.[0] ?? null;

function address(a) {
  if (!isAddress(a)) throw new TypeError("Not an address: " + a);
  return a.slice(2).toLowerCase().padStart(64, "0");
}

const params = (m) =>
  address(m.loanToken.address) + address(m.collateralToken.address) + address(m.oracle) + address(m.irm) + word(m.lltv);

export const read = {
  market: (m) => "0x5c60e39a" + m.id.slice(2),
  position: (m, who) => "0x93c52062" + m.id.slice(2) + address(who),
  price: () => "0xa035b1fe",
  target: (m) => "0x01977b57" + m.id.slice(2),
  rate: (m, t) =>
    "0x8c00bf6b" + params(m) + [t.supply, t.supplyShares, t.borrow, t.borrowShares, t.lastUpdate, t.fee].map(word).join(""),
  balance: (who) => "0x70a08231" + address(who),
  allowance: (who, spender) => "0xdd62ed3e" + address(who) + address(spender),
  timestamp: () => "0x0f28c97d",
  block: () => "0x42cbb15c",
  eth: (who) => "0x4d2301cc" + address(who), // Multicall3 answers this one
};

const NO_DATA = word(0); // empty trailing `bytes`: we never use Morpho's callbacks

export const write = {
  approve: (spender, amount) => "0x095ea7b3" + address(spender) + word(amount),
  lend: (m, amount, who) => "0xa99aad89" + params(m) + word(amount) + word(0) + address(who) + word(288) + NO_DATA,
  withdrawLent: (m, amount, shares, who) => "0x5c2bea49" + params(m) + word(amount) + word(shares) + address(who) + address(who),
  addCollateral: (m, amount, who) => "0x238d6579" + params(m) + word(amount) + address(who) + word(256) + NO_DATA,
  takeCollateral: (m, amount, who) => "0x8720316d" + params(m) + word(amount) + address(who) + address(who),
  borrow: (m, amount, who) => "0x50d8cd4b" + params(m) + word(amount) + word(0) + address(who) + address(who),
  repay: (m, amount, shares, who) => "0x20b76e81" + params(m) + word(amount) + word(shares) + address(who) + word(288) + NO_DATA,
};

/** Encodes Multicall3.aggregate3, so one request reads a whole screen from a single block. */
export function encodeMulticall(calls) {
  const tuples = calls.map(({ to, data }) => {
    const bytes = data.slice(2);
    const len = bytes.length / 2;
    return address(to) + word(1) + word(96) + word(len) + bytes.padEnd(Math.ceil(len / 32) * 64, "0");
  });
  let offset = calls.length * 32;
  const heads = tuples.map((t) => {
    const h = word(offset);
    offset += t.length / 2;
    return h;
  });
  return "0x82ad56cb" + word(32) + word(calls.length) + heads.join("") + tuples.join("");
}

export function decodeMulticall(hex) {
  const b = hex.slice(2);
  const at = (byte) => Number(BigInt("0x" + b.slice(byte * 2, byte * 2 + 64)));
  const base = at(0) + 32;
  return Array.from({ length: at(base - 32) }, (_, i) => {
    const tuple = base + at(base + i * 32);
    const bytes = tuple + at(tuple + 32);
    const len = at(bytes);
    return { ok: at(tuple) === 1, data: "0x" + b.slice((bytes + 32) * 2, (bytes + 32 + len) * 2) };
  });
}

/** The text of a contract revert, or null. */
export function revertReason(hex) {
  if (typeof hex !== "string" || !hex.startsWith("0x08c379a0")) return null;
  const b = hex.slice(10);
  const len = Number(BigInt("0x" + b.slice(64, 128)));
  const bytes = (b.slice(128, 128 + len * 2).match(/../g) || []).map((h) => parseInt(h, 16));
  return new TextDecoder().decode(new Uint8Array(bytes));
}

// ---- what the wallet signs --------------------------------------------------
// Each plan is a list of { say, to, data, change }. `say` is shown to the person
// before they sign, and `change` is what the step should do, so the page can
// check that it did. Approvals are for the exact amount, never unlimited, and
// every recipient is the wallet that signs.

function approval(cfg, token, amount, allowance) {
  if (allowance >= amount) return [];
  return [{ say: `Allow Morpho to move ${show(amount, token)}, this once`, to: token.address, data: write.approve(cfg.morpho, amount), change: { allow: amount, token: token.name } }];
}

const act = (cfg, say, data, change) => ({ say, to: cfg.morpho, data, change });
const show = (units, token) => `${toDecimal(units, token.decimals)} ${token.name}`;

export function planLend(cfg, m, amount, who, allowance) {
  return [
    ...approval(cfg, m.loanToken, amount, allowance),
    act(cfg, `Lend ${show(amount, m.loanToken)}`, write.lend(m, amount, who), { lend: amount }),
  ];
}

export function planBorrow(cfg, m, collateral, amount, who, allowance) {
  const steps = [];
  if (collateral > 0n) {
    steps.push(...approval(cfg, m.collateralToken, collateral, allowance));
    steps.push(act(cfg, `Put in ${show(collateral, m.collateralToken)} as collateral`, write.addCollateral(m, collateral, who), { collateral }));
  }
  if (amount > 0n) steps.push(act(cfg, `Borrow ${show(amount, m.loanToken)}`, write.borrow(m, amount, who), { borrow: amount }));
  return steps;
}

/** Interest keeps running while the wallet is open, so "all" is approved with 0.01% to spare. */
export const repayAllowance = (debt) => debt + debt / 10_000n + 1n;

/** `amount` null means all of it. That goes by shares, which leaves no dust behind. */
export function planRepay(cfg, m, pos, debt, amount, who, allowance) {
  const all = amount === null;
  return [
    ...approval(cfg, m.loanToken, all ? repayAllowance(debt) : amount, allowance),
    all
      ? act(cfg, "Repay the whole loan", write.repay(m, 0n, pos.borrowShares, who), { repay: null })
      : act(cfg, `Repay ${show(amount, m.loanToken)}`, write.repay(m, amount, 0n, who), { repay: amount }),
  ];
}

export function planTakeCollateral(cfg, m, amount, who) {
  return [act(cfg, `Take out ${show(amount, m.collateralToken)}`, write.takeCollateral(m, amount, who), { collateral: -amount })];
}

export function planWithdrawLent(cfg, m, pos, amount, who) {
  return amount === null
    ? [act(cfg, "Withdraw everything you lent", write.withdrawLent(m, 0n, pos.supplyShares, who), { withdraw: null })]
    : [act(cfg, `Withdraw ${show(amount, m.loanToken)}`, write.withdrawLent(m, amount, 0n, who), { withdraw: amount })];
}

/**
 * Did the step do its job? Judged by what the contracts say afterwards. A
 * receipt isn't enough: a smart wallet can report success for a bundle whose
 * inner call failed, and a sped-up transaction lands under another hash.
 * `before` and `after` are { allowance, supplyShares, borrowShares, collateral }.
 */
export function took(change, before, after) {
  if (liquidated(change, before, after)) return false;
  if (change.allow !== undefined) return after.allowance >= change.allow;
  if (change.collateral !== undefined) {
    return change.collateral > 0n
      ? after.collateral >= before.collateral + change.collateral
      : after.collateral <= before.collateral + change.collateral;
  }
  if (change.borrow !== undefined) return after.borrowShares > before.borrowShares;
  if (change.repay !== undefined) return change.repay === null ? after.borrowShares === 0n : after.borrowShares < before.borrowShares;
  if (change.lend !== undefined) return after.supplyShares > before.supplyShares;
  return change.withdraw === null ? after.supplyShares === 0n : after.supplyShares < before.supplyShares;
}

/** A liquidation also shrinks a loan and its collateral. Your own step only ever shrinks one of them. */
export function liquidated(change, before, after) {
  if (change.repay !== undefined) return after.collateral < before.collateral;
  return change.collateral < 0n && after.borrowShares < before.borrowShares;
}

/** The loan as a share of its collateral once a step has happened, or 0 if the step can't raise it. */
export function ltvAfter(change, m, pos, b) {
  const raises = change.borrow !== undefined || change.collateral < 0n;
  if (!raises) return 0;
  const h = holdings(m, pos, b);
  return loanToValue(h.debt + (change.borrow ?? 0n), h.collateral + (change.collateral ?? 0n), b.price);
}

/** Joins token details onto each market so nothing downstream looks them up by hand. */
export function loadConfig(json) {
  const markets = json.markets.map((m) => ({ ...m, loanToken: json.tokens[m.loan], collateralToken: json.tokens[m.collateral] }));
  return { ...json, markets };
}
