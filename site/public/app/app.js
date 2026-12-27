// The page: reads the pool from Base, draws the gauge, and walks a wallet
// through signing. What gets signed is built in pool.js.

import * as p from "./pool.js";
import { pause, reader } from "./base.js";
import { drawGauge, element, json, number, percent, put, say, short } from "./gauge.js";

const $ = (id) => document.getElementById(id);

/** At /position the app only looks after what's already there. It's all that people in countries the site isn't offered in can open. */
const only = /\/position$/.test(location.pathname);
document.body.classList.toggle("only", only);

const [cfg, past] = await Promise.all([json("markets.json").then(p.loadConfig), json("history.json").catch(() => null)]);
const { rpc, readAll, noOlder, marketReads, decodeReads } = reader(cfg);
const marketFor = (asset) => cfg.markets.find((m) => m.key === asset);
const tokens = Object.values(cfg.tokens);

const state = {
  tab: "borrow",
  // Euros are what people in Europe spend, and what usually costs less here.
  borrow: { asset: /^(Europe\/(?!London)|Atlantic\/(Madeira|Azores|Canary))/.test(Intl.DateTimeFormat().resolvedOptions().timeZone) ? "EURC" : "USDC", amount: "5000", collateral: "", ltv: p.DEFAULT_LTV, pinned: "ltv" },
  lend: { asset: "USDC", amount: "1000" },
  change: null, // the edit open on the position tab: { kind, key, text }
  books: null,
  wallet: null, // { provider, account, id }
  positions: {},
  balances: {},
  allowances: {},
  eth: null, // for network fees
  look: null, // an address being looked up: { account, positions }. Never used for signing.
};

// ---- words and numbers -------------------------------------------------------

const stable = (m) => (m.loan === "BTC" ? m.collateral : m.loan);
const money = (m, v, places = 0) => ({ USDC: "$", EURC: "€" })[stable(m)] + new Intl.NumberFormat("en-US", { minimumFractionDigits: places, maximumFractionDigits: places }).format(v);
const places = (token) => (token.decimals === 8 ? 8 : 2);
const amount = (units, token) => {
  const v = p.toNumber(units, token.decimals);
  const cents = token.decimals !== 8 && Math.round(v * 100) % 100 !== 0; // 0.20, never 0.2
  return `${new Intl.NumberFormat("en-US", { maximumFractionDigits: places(token), minimumFractionDigits: cents ? 2 : 0 }).format(v)} ${token.name}`;
};

const yearTo = (m) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(m.pastYear.to));

/** What people call a token. The page says which token it is wherever that matters. */
const word = (token) => ({ EURC: "euros", USDC: "dollars", cbBTC: "BTC" })[token.name];

/** Pool-sized amounts, like $145M. */
const pooled = (units, m) => {
  const v = p.toNumber(units, m.loanToken.decimals);
  return m.loan === "BTC" ? `${number(v, 4)} BTC` : { USDC: "$", EURC: "€" }[m.loan] + short(v);
};

/** Rounds up to a length people can read. Up, so the loan never opens above the size chosen. */
function tidyUp(units, token) {
  const keep = token.decimals === 8 ? 5 : 2;
  const step = 10n ** BigInt(token.decimals - keep);
  return ((units + step - 1n) / step) * step;
}

// ---- reading Base --------------------------------------------------------------

const readings = { ok: false, failed: false };

/** Reads everything on screen. True if it worked. */
async function refresh(again = true) {
  const began = Date.now();
  const who = state.wallet?.account;
  const look = state.look;
  const calls = [{ to: cfg.multicall, data: p.read.timestamp() }, { to: cfg.multicall, data: p.read.block() }];
  for (const m of cfg.markets) {
    calls.push(...marketReads(m));
    if (who) calls.push({ to: cfg.morpho, data: p.read.position(m, who) });
    if (look) calls.push({ to: cfg.morpho, data: p.read.position(m, look.account) });
  }
  if (who) {
    calls.push({ to: cfg.multicall, data: p.read.eth(who) });
    for (const t of tokens) {
      calls.push({ to: t.address, data: p.read.balance(who) }, { to: t.address, data: p.read.allowance(who, cfg.morpho) });
    }
  }
  try {
    const { replies } = await noOlder(async () => {
      const replies = await readAll(calls);
      return { replies, block: Number(BigInt(replies[1])) };
    });
    const next = () => replies.shift();
    const now = Number(BigInt(next()));
    next(); // the block
    const found = {}, positions = {}, seen = {}, balances = {}, allowances = {};
    for (const m of cfg.markets) {
      found[m.key] = decodeReads(next(), next(), next());
      if (who) positions[m.key] = p.decodePosition(next());
      if (look) seen[m.key] = p.decodePosition(next());
    }
    const eth = who ? BigInt(next()) : null;
    if (who) for (const t of tokens) (balances[t.name] = BigInt(next())), (allowances[t.name] = BigInt(next()));
    const rates = await readAll(cfg.markets.map((m) => ({ to: m.irm, data: p.read.rate(m, found[m.key].raw) })));
    if (who !== state.wallet?.account) return false; // the wallet changed while we were asking
    state.books = Object.fromEntries(
      cfg.markets.map((m, i) => [m.key, p.book(m, found[m.key].raw, BigInt(rates[i]), found[m.key].target, found[m.key].price, now)]),
    );
    Object.assign(state, { positions, balances, allowances, eth });
    if (look) look.positions = seen; // if they've moved on to another address, nobody reads this one
    Object.assign(readings, { ok: true, failed: false });
  } catch {
    // One bad answer isn't news, so it asks again before saying so. If Base was slow to fail, they've waited long enough.
    if (again && Date.now() - began < 3000) return pause(500).then(() => refresh(false));
    readings.failed = true;
  }
  render();
  if (flights().length > 0 && !session) lookForFlights();
  return !readings.failed;
}

/** One side of the pool and one wallet's place in it, as of now. */
async function latest(m, who) {
  const { answers } = await noOlder(async () => {
    const answers = await readAll([
      { to: cfg.multicall, data: p.read.block() },
      { to: cfg.multicall, data: p.read.timestamp() },
      ...marketReads(m),
      { to: cfg.morpho, data: p.read.position(m, who) },
    ]);
    return { answers, block: Number(BigInt(answers[0])) };
  });
  const [, now, market, price, target, position] = answers;
  const found = decodeReads(market, price, target);
  const [rate] = await readAll([{ to: m.irm, data: p.read.rate(m, found.raw) }]);
  return { pos: p.decodePosition(position), b: p.book(m, found.raw, BigInt(rate), found.target, found.price, Number(BigInt(now))) };
}

/** Connected, but this wallet's loans haven't been read. That's not the same as having none. */
const unread = (m) => Boolean(state.wallet) && !state.positions[m.key];

function drawPrice(m, b, liquidation) {
  $("price").textContent = `BTC is ${money(m, b.btc)}.`; // the gauge, for people who can't see it
  const above = m.collateral !== "BTC";
  const max = b.btc * (above ? 2.4 : 1.3);
  drawGauge({
    max,
    now: b.btc,
    nowText: money(m, b.btc),
    level: liquidation,
    levelText: liquidation && [money(m, liquidation), "liquidation"],
    above,
    unit: (v) => money(m, v / 1000) + "k",
  });
}

function drawLentOut(b) {
  $("price").textContent = "";
  drawGauge({
    max: 100,
    now: null,
    level: b.used * 100,
    levelText: [percent(b.used, 1), "lent out"],
    calm: true,
    unit: (v) => number(v) + "%",
  });
}

// ---- what someone new to Base needs to know -----------------------------------------

const GUIDE = "how#start";
const guide = (text, href = GUIDE) => element("a", { href, textContent: text });

/** The words above stand for tokens, and that's the first thing to trip over. */
function explain(id, ...tokens) {
  const names = tokens.map((t, i) => `${i === 0 && t.name !== "cbBTC" ? word(t)[0].toUpperCase() + word(t).slice(1) : word(t)}${i === 0 ? " here" : ""} ${t.name === "cbBTC" ? "is" : "are"} ${t.name}`);
  put($(id), `${names.join(" and ")}, on the Base network. `, guide("What that means, and how to get it", tokens.some((t) => t.name === "cbBTC") ? GUIDE : "how#lend"), ".");
}

function renderHelp(id, missing, use) {
  const parts = [];
  if (missing) {
    const has = state.balances[missing.name];
    parts.push(
      missing.name === "cbBTC" ? "Ordinary Bitcoin doesn’t count until it’s turned into cbBTC on Base. " : `${missing.name} on Ethereum or another network doesn’t show here. `,
      guide(missing.name === "cbBTC" ? "How to do that" : "How to move it"),
      ". ",
    );
    if (has > 0n && use) parts.push(element("button", { type: "button", className: "link", textContent: `Use the ${amount(has, missing)} there is`, onclick: () => use(p.toDecimal(has, missing.decimals)) }), ". ");
  }
  if (state.wallet && state.eth === 0n) {
    parts.push("This wallet has no ETH on Base, and that’s what pays the network fees. About 0.003 ETH covers a lot of steps. ", guide("How to get some"), ". MetaMask can usually take the fee in cbBTC or USDC instead, but not in EURC.");
  }
  put($(id), ...parts);
  $(id).hidden = parts.length === 0;
}

// ---- borrow --------------------------------------------------------------------

/** Everything the borrow form shows, worked out from what's typed and what's on chain. */
function borrowing() {
  const f = state.borrow;
  const m = marketFor(f.asset);
  const b = state.books?.[m.key];
  if (!b) return { m };
  // A second loan joins the first, so everything here is about both together.
  const h = state.positions[m.key] ? p.holdings(m, state.positions[m.key], b) : { debt: 0n, collateral: 0n };
  // Until there's a loan, the box means everything behind it, so what's already in counts.
  const already = h.debt === 0n ? h.collateral : 0n;
  const out = { m, b, already, loan: 0n, collateral: 0n, joined: h.debt > 0n, unread: unread(m), problem: "" };
  try {
    out.loan = p.readAmount(f.amount, m.loanToken.decimals);
    if (f.pinned === "ltv") {
      const needed = p.collateralFor(h.debt + out.loan, f.ltv, b.price);
      out.collateral = needed > h.collateral ? tidyUp(needed - h.collateral, m.collateralToken) : 0n;
      f.collateral = p.toDecimal(out.collateral + already, m.collateralToken.decimals);
    } else {
      const wanted = p.readAmount(f.collateral, m.collateralToken.decimals);
      out.collateral = wanted > already ? wanted - already : 0n;
    }
  } catch (error) {
    return { ...out, problem: error.message };
  }
  out.owed = h.debt;
  out.ltv = p.loanToValue(h.debt + out.loan, h.collateral + out.collateral, b.price);
  if (f.pinned === "collateral" && Number.isFinite(out.ltv) && out.ltv > 0) f.ltv = out.ltv * 100;
  out.liquidation = Number.isFinite(out.ltv) ? p.liquidationPrice(m, out.ltv, b.btc) : null;

  const balance = state.balances[m.collateralToken.name];
  out.short = Boolean(state.wallet) && balance < out.collateral;
  if (out.loan > b.room) {
    out.empty = m.loan === "BTC" && b.free <= 1000n; // the dust that opened the market
    out.problem = out.empty
      ? "Nobody is lending BTC here yet, so there’s none to borrow."
      : `Only ${pooled(b.room, m)} can be borrowed at once right now. More would set the rate climbing every day.`;
  } else if (out.loan > 0n && out.ltv * 100 > p.MAX_LTV + 0.01) {
    out.problem = Number.isFinite(out.ltv)
      ? `${out.joined ? "With what you already owe, the" : "That"} loan would be ${percent(out.ltv, 0)} of what you’re putting up. The most is ${p.MAX_LTV}%, so put up more or borrow less.`
      : `Put up some ${m.collateralToken.name} to borrow against.`;
  } else if (out.short) {
    out.problem = `This wallet has ${balance > 0n ? amount(balance, m.collateralToken) : "no " + m.collateralToken.name} on Base, and this needs ${amount(out.collateral, m.collateralToken)}.`;
  }
  return out;
}

/** How a loan this size would have fared in the past, in words. */
function pastOdds(m, ltv) {
  if (!past || ltv > p.MAX_LTV + 2) return "";
  const [, quarter, year] = p.pastOdds(past, m, ltv);
  const often = (v) => `**${v < 0.01 ? "less than 1%" : percent(v, 0)}** of the time`;
  const start = "Left alone, a loan this size opened since 2020 would";
  if (year === 0) return `${start} never have been liquidated within a year.`;
  if (quarter === 0) return `${start} have been liquidated within a year ${often(year)}, and never within 90 days.`;
  return `${start} have been liquidated within 90 days ${often(quarter)}, and within a year ${often(year)}.`;
}

function renderBorrow() {
  const f = state.borrow;
  const q = borrowing();
  const { m, b } = q;
  fill($("borrow-amount"), f.amount);
  fill($("borrow-collateral"), f.collateral);
  $("borrow-asset").value = f.asset;
  $("borrow-collateral-name").textContent = word(m.collateralToken);
  $("borrow-ltv").value = Math.min(p.MAX_LTV, f.ltv);
  put($("borrow-problem"), q.problem || "");
  $("borrow-empty").hidden = !q.empty;
  explain("borrow-means", m.collateralToken, m.loanToken);
  renderHelp("borrow-help", q.short && m.collateralToken, () => (Object.assign(state.borrow, { collateral: p.toDecimal(state.balances[m.collateralToken.name] + q.already, m.collateralToken.decimals), pinned: "collateral" }), typed()));
  submitButton($("borrow-go"), b && q.loan > 0n && !q.problem && !q.unread, !b ? "Reading the pool" : q.unread ? "Reading your wallet" : `Borrow ${amount(q.loan, m.loanToken)}`);
  if (!b) return;

  const kind = m.collateral === "BTC" ? "BTC is" : "dollars are";
  const size = Number.isFinite(q.ltv) && q.ltv > 0 ? q.ltv * 100 : f.ltv;
  const loan = q.joined ? "With what you already owe, the loan" : "Your loan";
  say($("borrow-ltv-text"), size > 100 ? `${loan} is **more** than your ${kind} worth` : `${loan} is **${Math.round(size)}%** of what your ${kind} worth`);
  // Past the limit there's no "if BTC falls": it couldn't be opened at all, and the problem says so.
  const opens = q.liquidation && q.ltv < p.lltv(m);
  if (q.unread) {
    say($("borrow-danger"), "Checking whether this wallet already has a loan here.");
  } else if (opens) {
    const move = Math.abs(q.liquidation / b.btc - 1);
    say(
      $("borrow-danger"),
      `If BTC ${m.collateral === "BTC" ? "falls" : "rises"} ${percent(move, 0)}, to **${money(m, q.liquidation)}**, your loan can be closed on the spot, without warning. Your ${m.collateral === "BTC" ? "BTC repays" : "dollars repay"} it, plus a further ${percent(p.penalty(m), 1)}.` +
        (q.joined ? ` That counts the ${amount(q.owed, m.loanToken)} you already owe.` : q.already > 0n ? ` That counts the ${amount(q.already, m.collateralToken)} you’ve already put in.` : ""),
    );
  } else {
    say($("borrow-danger"), "");
  }
  say($("borrow-odds"), opens && !q.unread ? pastOdds(m, size) : "");
  // Quoted as it will be once this loan is out, which matters in a small pool.
  const { borrowApy, used: after } = p.rates(b, q.loan < b.room ? q.loan : b.room);
  const yearly = p.toNumber(q.loan, m.loanToken.decimals) * borrowApy;
  const cost = m.loan === "BTC" ? `${number(yearly, 6)} BTC` : money(m, yearly, 2);
  const climbs = after > 0.9 ? " More than 90% of the pool is out on loan, so it’s climbing every day until that changes." : "";
  say($("borrow-cost"), `You pay **${percent(borrowApy)} a year**, about ${cost} at that rate. It’s variable${m.pastYear ? `, and in the year to ${yearTo(m)} it averaged ${m.pastYear.borrow.toFixed(1)}% and went as high as ${m.pastYear.highest.toFixed(1)}%` : ""}.${climbs} Interest is added to the loan, so the price it can be closed at moves closer over time.`);
  offerCheaper(m, borrowApy, q.loan);
  drawPrice(m, b, opens && !q.unread ? q.liquidation : null);
}

/** Euros and dollars often cost very different amounts. Nobody should find out afterwards. */
function offerCheaper(m, rate, loan) {
  const other = { USDC: "EURC", EURC: "USDC" }[m.loan];
  const b = other && state.books[other];
  const cheaper = b && loan <= b.room && p.rates(b, loan).borrowApy < rate - 0.005;
  $("borrow-other").hidden = !cheaper;
  if (!cheaper) return;
  const t = marketFor(other).loanToken;
  put(
    $("borrow-other"),
    `Borrowing ${word(t)} costs `, element("b", { textContent: percent(p.rates(b, loan).borrowApy) }), " a year today. ",
    element("button", { type: "button", className: "link", textContent: `Borrow ${word(t)} instead`, onclick: () => (Object.assign(state.borrow, { asset: other, pinned: "ltv" }), typed()) }),
    `. You’d then owe ${word(t)}, and if you need ${word(m.loanToken)}, a change in the exchange rate can cost more than you save.`,
  );
}

// ---- lend ----------------------------------------------------------------------

function lending() {
  const m = marketFor(state.lend.asset);
  const b = state.books?.[m.key];
  if (!b) return { m };
  const out = { m, b, units: 0n, problem: "" };
  try {
    out.units = p.readAmount(state.lend.amount, m.loanToken.decimals);
  } catch (error) {
    return { ...out, problem: error.message };
  }
  const balance = state.balances[m.loanToken.name];
  out.short = Boolean(state.wallet) && balance < out.units;
  if (out.short) out.problem = `This wallet has ${balance > 0n ? amount(balance, m.loanToken) : "no " + m.loanToken.name} on Base.`;
  return out;
}

function renderLend() {
  const q = lending();
  const { m, b } = q;
  fill($("lend-amount"), state.lend.amount);
  $("lend-asset").value = state.lend.asset;
  put($("lend-problem"), q.problem || "");
  explain("lend-means", m.loanToken);
  renderHelp("lend-help", q.short && m.loanToken, (all) => ((state.lend.amount = all), typed()));
  submitButton($("lend-go"), b && q.units > 0n && !q.problem && !unread(m), !b ? "Reading the pool" : unread(m) ? "Reading your wallet" : `Lend ${amount(q.units, m.loanToken)}`);
  if (!b) return;
  const { lendApy } = p.rates(b, 0n, q.units);
  const yearly = p.toNumber(q.units, m.loanToken.decimals) * lendApy;
  const earned = m.loan === "BTC" ? `${number(yearly, 6)} BTC` : money(m, yearly, 2);
  const idle = b.used < 0.0001;
  say($("lend-earn"), idle ? `Nobody is borrowing ${word(m.loanToken)} here yet, so this earns nothing until someone does.` : `You earn **${percent(lendApy)} a year**, about ${earned} at that rate. Borrowers set the rate, so it moves and isn’t guaranteed.${m.pastYear ? ` In the year to ${yearTo(m)} it averaged ${m.pastYear.lend.toFixed(1)}%.` : ""}`);
  say($("lend-exit"), `${percent(b.used, 1)} of the pool is out on loan. **${pooled(b.free, m)}** can be withdrawn right now. If it’s all lent out, you wait until borrowers repay or others lend.`);
  say(
    $("lend-risk"),
    m.collateral === "BTC"
      ? "Loans are backed by cbBTC, Coinbase’s token for Bitcoin, and the pool counts each one as exactly one BTC. If BTC falls too fast for loans to be closed in time, or cbBTC stops being worth one BTC, lenders take the loss, and nothing insures it."
      : "Loans are backed by USDC. The pool has hardly been used, and Morpho’s own app calls it an unverified market. If BTC rises too fast for loans to be closed in time, lenders take the loss, and nothing insures it.",
  );
  drawLentOut(b);
}

// ---- position ------------------------------------------------------------------

const CHANGES = {
  repay: { verb: "Repay", token: (m) => m.loanToken, all: true },
  add: { verb: "Add", token: (m) => m.collateralToken },
  take: { verb: "Take out", token: (m) => m.collateralToken, all: true },
  withdraw: { verb: "Withdraw", token: (m) => m.loanToken, all: true },
};

/** Where a change leaves the loan, in words. */
function leaves(m, b, debt, collateral) {
  if (debt === 0n) return "That pays off the loan.";
  const ltv = p.loanToValue(debt, collateral, b.price);
  if (!Number.isFinite(ltv) || ltv >= p.lltv(m)) return "**That isn’t enough.** The loan could still be liquidated right now.";
  const line = p.liquidationPrice(m, ltv, b.btc);
  return `That leaves the loan at **${percent(ltv, 0)}** of its collateral, liquidated if BTC ${m.collateral === "BTC" ? "falls" : "rises"} ${percent(Math.abs(line / b.btc - 1), 0)}, to **${money(m, line)}**.`;
}

/** Turns an edit on the position tab into steps to sign, or the reason it can't be done. */
function planChange(m) {
  const { kind, text, all } = state.change;
  const who = state.wallet.account;
  const pos = state.positions[m.key];
  const b = state.books[m.key];
  const h = p.holdings(m, pos, b);
  const token = CHANGES[kind].token(m);
  const balance = state.balances[token.name];
  const allowance = state.allowances[token.name];
  let units = 0n;
  try {
    if (!all) units = p.readAmount(text, token.decimals);
  } catch (error) {
    return { problem: error.message };
  }
  if (!all && units === 0n) return {};
  const from = { USDC: "send USDC on Base from Coinbase or Kraken", EURC: "send EURC on Base from Coinbase", cbBTC: "send Bitcoin from Coinbase and pick Base as the network" }[token.name];
  const lacking = (needed) => `This wallet has ${balance > 0n ? amount(balance, token) : "no " + token.name} on Base, and this needs ${amount(needed, token)}. A smaller amount helps too. Swap something else in this wallet for ${token.name}, or ${from}.`;

  if (kind === "repay") {
    const whole = all || (p.repayAllowance(units) >= h.debt && balance >= h.debt);
    const needed = whole ? p.repayAllowance(h.debt) : units;
    if (balance < (whole ? h.debt : units)) return { problem: lacking(needed) };
    return { leaves: leaves(m, b, whole ? 0n : h.debt - units, h.collateral), steps: p.planRepay(cfg, m, pos, h.debt, whole ? null : units, who, allowance), done: whole ? "The loan is repaid. You can take your collateral out." : "Repaid." };
  }
  if (kind === "add") {
    if (balance < units) return { problem: lacking(units) };
    return { leaves: h.debt > 0n ? leaves(m, b, h.debt, h.collateral + units) : "", steps: p.planBorrow(cfg, m, units, 0n, who, allowance), done: "Added to your collateral." };
  }
  if (kind === "take") {
    const out = all ? h.collateral : units;
    if (out > h.collateral) return { problem: `There’s ${amount(h.collateral, token)} in there.` };
    if (h.debt > 0n) {
      const ltv = p.loanToValue(h.debt, h.collateral - out, b.price);
      if (ltv * 100 > p.MAX_LTV) {
        return { problem: Number.isFinite(ltv) ? `That would make the loan ${percent(ltv, 0)} of what’s left. The most is ${p.MAX_LTV}%, so take less or repay some first.` : "Repay the loan first, then take everything out." };
      }
    }
    return { leaves: h.debt > 0n ? leaves(m, b, h.debt, h.collateral - out) : "", steps: p.planTakeCollateral(cfg, m, out, who), done: "It’s back in your wallet, on Base." };
  }
  const whole = all || units >= h.lent;
  const wanted = whole ? h.lent : units;
  if (wanted > b.free) return { problem: `Only ${amount(b.free, token)} is free right now, and the rest is out on loan. Take that now and the rest as borrowers repay.` };
  return { steps: p.planWithdrawLent(cfg, m, pos, whole ? null : units, who), done: "It’s back in your wallet, on Base." };
}

let drawnPosition = ""; // so a refresh doesn't take the cursor away from someone typing

function renderPosition() {
  const list = $("position-list");
  const first = state.books?.USDC;
  const look = lookedUp();
  if (!look) put($("look-said"), "");
  const positions = look ? look.positions : state.positions;
  const read = look ? positions !== null : !cfg.markets.some(unread);
  const name = look ? shortened(look.account) : "this wallet";

  if (!look && !state.wallet) {
    redraw(
      list,
      element("p", { className: "sentence", textContent: "See what you owe and what you’ve lent" }),
      element("button", { type: "button", className: "go", textContent: "Connect wallet", onclick: connect }),
    );
    return first && drawPrice(marketFor("USDC"), first, null);
  }
  if (!read) {
    redraw(
      list,
      element("p", { className: "sentence", textContent: readings.failed ? `Couldn’t read ${name}’s loans` : `Reading ${name}’s loans` }),
      element("p", { className: "fact", textContent: readings.failed ? "That doesn’t mean there aren’t any. This page keeps trying." : "" }),
    );
    return first && drawPrice(marketFor("USDC"), first, null);
  }

  const { blocks, nearest } = loansOf(positions, !look);
  drawPrice(nearest?.m ?? marketFor("USDC"), nearest?.b ?? first, nearest?.liquidation ?? null);

  if (!look && list.contains(document.activeElement) && document.activeElement.matches("input") && drawnPosition === changeKey()) {
    // The box stays as it is. The words around it don't, because people act on them.
    const words = (root) => [...root.querySelectorAll("h2, .holding > .fact")];
    const now = words(element("div", {}, ...blocks)), old = words(list);
    if (now.length === old.length) {
      old.forEach((el, i) => el.replaceChildren(...now[i].childNodes));
      return list.querySelector(".change").update();
    }
  }
  drawnPosition = look ? "" : changeKey();
  if (nearest && cfg.alerts) blocks.push(element("p", { className: "row" }, warnMe(look ? look.account : state.wallet.account)));
  if (look) {
    const heading = element("p", { className: "sentence", textContent: blocks.length ? name : `Nothing in these pools from ${name}` });
    put($("look-said"), blocks.length ? `Found ${name}. What it has is shown above.` : `Nothing in these pools from ${name}.`);
    redraw(list, heading, ...blocks, ownerNote(blocks.length > 0, nearest));
    return;
  }
  if (blocks.length === 0) {
    blocks.push(
      element("p", { className: "sentence", textContent: `Nothing in these pools from ${shortened(state.wallet.account)}` }),
      element("p", { className: "fact", textContent: "A variable-rate loan made inside the Coinbase app sits in a separate wallet. Paste that wallet’s address below to look at it here. A fixed-rate loan won’t show." }),
      element("p", { className: "row offer" }, element("a", { href: "#borrow", textContent: "Borrow against BTC" }), element("a", { href: "#lend", textContent: "Lend dollars" })),
    );
  }
  redraw(list, ...blocks);
}

/** Replaces what's there and gives the keyboard back its place, since this happens on every refresh. */
function redraw(list, ...blocks) {
  const next = element("div", {}, ...blocks);
  if (next.innerHTML === list.innerHTML) return;
  const controls = () => [...list.querySelectorAll("a, button, input")];
  const at = controls().indexOf(document.activeElement);
  const label = at < 0 ? null : document.activeElement.textContent;
  list.replaceChildren(...next.childNodes);
  const same = controls()[at];
  if (same && same.textContent === label) same.focus({ preventScroll: true });
}

/** The address being looked up, unless it's the connected wallet's own, which gets the full view. */
const lookedUp = () => (state.look && state.look.account.toLowerCase() !== state.wallet?.account.toLowerCase() ? state.look : null);

/**
 * What an address has in the pool, in words, and its loan nearest to liquidation.
 * Only the connected wallet's own come with buttons.
 */
function loansOf(positions, yours) {
  let nearest = null;
  const blocks = [];
  for (const m of cfg.markets) {
    const b = state.books[m.key];
    const h = p.holdings(m, positions[m.key], b);
    if (h.debt > 0n || h.collateral > 0n) {
      const facts = [];
      if (h.debt > 0n) {
        const move = h.health > 1 ? Math.abs(h.liquidation / b.btc - 1) : 0;
        if (!nearest || move < nearest.move) nearest = { m, b, move, liquidation: h.liquidation };
        const size = `The loan is ${percent(h.ltv, 0)} of ${yours ? "your" : "its"} collateral`;
        facts.push(
          h.health > 1
            ? `${size}. ${yours ? "You’re" : "It’s"} liquidated if BTC ${m.collateral === "BTC" ? "falls" : "rises"} ${percent(move, 0)}, to **${money(m, h.liquidation)}**.`
            : `${size}, so it can be **liquidated right now**. Repaying enough, or adding enough collateral, stops that.`,
        );
        if (!yours && h.ltv * 100 > p.DEFAULT_LTV) {
          const { add, repay } = p.backTo(h, p.DEFAULT_LTV, b.price);
          facts.push(`Repaying ${amount(tidyUp(repay, m.loanToken), m.loanToken)}, or adding ${amount(tidyUp(add, m.collateralToken), m.collateralToken)}, would bring it back to ${p.DEFAULT_LTV}%.`);
        }
        facts.push(`It costs ${percent(b.borrowApy)} a year today${b.used > 0.9 ? ", and that’s climbing every day because more than 90% of the pool is out on loan" : ""}.`);
      }
      const title =
        h.debt > 0n
          ? `${yours ? "You owe" : "Owes"} ${amount(h.debt, m.loanToken)} against ${amount(h.collateral, m.collateralToken)}`
          : `${yours ? "You have" : "Has"} ${amount(h.collateral, m.collateralToken)} in, and no loan`;
      blocks.push(holding(m, title, facts, !yours ? [] : h.debt > 0n ? ["repay", "add", "take"] : ["take"]));
    }
    if (h.lent > 0n) {
      blocks.push(holding(m, `${yours ? "You’re lending" : "Lending"} ${amount(h.lent, m.loanToken)}`, [`It earns ${percent(b.lendApy)} a year today.`], yours ? ["withdraw"] : []));
    }
  }
  return { blocks, nearest };
}

/** Opens the alerts bot with this address already filled in. */
const warnMe = (account) =>
  element("a", { className: "go", href: `${cfg.alerts}?start=${account}`, target: "_blank", rel: "noreferrer", textContent: "Warn me on Telegram before that happens" });

function ownerNote(found, loan) {
  const note = element("p", { className: "fact" });
  if (loan) note.append("If you got this loan in the Coinbase app, repay it or add Bitcoin there. ");
  if (!found) note.append("This looks in the three BTC pools on this site, so it can’t see a fixed-rate loan or a loan anywhere else. A loan from the Coinbase app is in a separate wallet, not at the address you receive money at. If you know you have a loan, this doesn’t mean it’s safe.");
  else if (state.wallet) note.append(`This page is connected to ${shortened(state.wallet.account)}, not this address. If this one is yours too, open it in your wallet and connect it here. `, element("a", { href: "#position", textContent: "See the connected one" }), ".");
  else note.append(loan ? "If it’s in your own wallet, " : "If it’s yours, ", element("button", { type: "button", className: "link", textContent: "connect that wallet", onclick: connect }), " to repay, add collateral or take money out.");
  return note;
}

const changeKey = () => state.wallet.account + (state.change ? state.change.kind + state.change.key : "");

function holding(m, title, facts, kinds) {
  const block = element("section", { className: "holding" }, element("h2", { textContent: title }));
  for (const f of facts) {
    const line = element("p", { className: "fact" });
    say(line, f);
    block.append(line);
  }
  const row = element("p", { className: "row" });
  for (const kind of kinds) {
    const c = CHANGES[kind];
    row.append(
      element("button", {
        type: "button",
        className: "quiet",
        textContent: kind === "repay" || kind === "withdraw" ? c.verb : `${c.verb} ${c.token(m).name}`,
        onclick() {
          state.change = { kind, key: m.key, text: "", all: false };
          renderPosition();
          block.isConnected || $("position-list").querySelector(".change input")?.focus();
        },
      }),
    );
  }
  if (kinds.length > 0) block.append(row);
  if (state.change?.key === m.key && kinds.includes(state.change.kind)) block.append(changeForm(m));
  return block;
}

function changeForm(m) {
  const c = CHANGES[state.change.kind];
  const token = c.token(m);
  const input = element("input", { inputMode: "decimal", autocomplete: "off", value: state.change.all ? "all" : state.change.text });
  input.setAttribute("aria-label", `${c.verb}, in ${token.name}`);
  const problem = element("p", { className: "problem" });
  problem.setAttribute("role", "alert");
  const result = element("p", { className: "fact" });
  result.setAttribute("role", "status");
  const go = element("button", { type: "submit", className: "go", textContent: c.verb });
  const update = () => {
    const plan = planChange(m);
    put(problem, plan.problem || "");
    say(result, plan.problem ? "" : plan.leaves || "");
    go.disabled = !plan.steps;
    return plan;
  };
  input.oninput = () => {
    state.change.all = false;
    state.change.text = input.value;
    update();
  };
  const row = element("p", { className: "row" }, go);
  if (c.all) {
    row.append(
      element("button", {
        type: "button",
        className: "quiet",
        textContent: "All of it",
        onclick() {
          state.change.all = true;
          input.value = "all";
          update();
        },
      }),
    );
  }
  // Someone in a hurry wants to know how much is enough.
  const kind = state.change.kind;
  const enough = (b = state.books[m.key]) => (kind === "add" || kind === "repay" ? p.backTo(p.holdings(m, state.positions[m.key], b), p.DEFAULT_LTV, b.price)[kind] : 0n);
  if (enough() > 0n) {
    row.append(
      element("button", {
        type: "button",
        className: "quiet",
        textContent: `Enough for ${p.DEFAULT_LTV}%`,
        onclick() {
          const text = p.toDecimal(tidyUp(enough(), token), token.decimals);
          Object.assign(state.change, { all: false, text });
          input.value = text;
          update();
        },
      }),
    );
  }
  const form = element("form", { className: "change" }, element("p", {}, c.verb + " ", input, " " + token.name), result, problem, row);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const change = state.change;
    if (waitingOnFlight()) return;
    if (!(await refresh())) return (problem.textContent = NOT_STARTED);
    if (state.change !== change) return; // they moved on while it was reading
    const plan = update();
    if (plan.steps) sign(plan.steps.at(-1).say, m, plan.steps, plan.done, { terms: plan.leaves });
  };
  update();
  return Object.assign(form, { update });
}

// ---- wallet --------------------------------------------------------------------

const announced = new Map();
addEventListener("eip6963:announceProvider", (event) => {
  const { info, provider } = event.detail ?? {};
  if (info?.uuid && provider?.request) announced.set(info.uuid, { name: String(info.name).slice(0, 40), id: String(info.rdns), provider });
});
dispatchEvent(new Event("eip6963:requestProvider"));

function available() {
  if (announced.size > 0) return [...announced.values()];
  return window.ethereum ? [{ name: "Browser wallet", id: "injected", provider: window.ethereum }] : [];
}

/** On a phone, no page can reach a wallet unless it's open in that wallet's own browser. */
const onPhone =
  navigator.userAgentData?.mobile ||
  /Android|iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1); // an iPad says it's a Mac

const away = (href, text) => element("a", { className: "quiet", href, target: "_blank", rel: "noreferrer", textContent: text });

function noWallet() {
  if (!onPhone) {
    return ask("You need a wallet to sign with", [
      element("p", { textContent: "Add one to this browser, then reload this page. Your numbers will still be here." }),
      away("https://rabby.io", "Get Rabby"),
      away("https://metamask.io/download", "Get MetaMask"),
      away("https://www.coinbase.com/wallet", "Get Coinbase Wallet"),
      element("p", { textContent: "Use these links. Searching for a wallet turns up copies that steal money. If you have a Ledger or a Trezor, connect it to Rabby or MetaMask." }),
      element("p", {}, guide("Everything you need to start")),
    ]);
  }
  const here = "https://" + location.host + "/", enc = encodeURIComponent(here);
  const copy = element("button", { type: "button", className: "quiet", textContent: "Copy this page’s address" });
  copy.onclick = () => navigator.clipboard?.writeText(here).then(() => (copy.textContent = "Copied"), () => (copy.textContent = here));
  ask("Open this page in your wallet app", [
    element("p", { textContent: "A phone’s browser can’t reach a wallet, so this has to happen in the wallet app’s own browser." }),
    away("https://link.metamask.io/dapp/" + location.host, "Open in MetaMask"),
    away(`https://phantom.com/ul/browse/${enc}?ref=${enc}`, "Open in Phantom"),
    away("https://go.cb-w.com/dapp?cb_url=" + enc, "Open in Coinbase Wallet"),
    copy,
    element("p", {}, "No wallet yet? ", guide("Everything you need to start")),
  ]);
}

async function connect() {
  const found = available();
  if (found.length === 0) return noWallet();
  if (found.length === 1) return use(found[0], true);
  ask(
    "Which wallet?",
    found.map((w) => element("button", { type: "button", className: "quiet", textContent: w.name, onclick: () => ($("wallets").close(), use(w, true)) })),
  );
}

function ask(title, children) {
  $("wallets-title").textContent = title;
  $("wallets-list").replaceChildren(...children);
  $("wallets").showModal();
}

async function use({ provider, id }, prompt) {
  let accounts;
  const button = $("connect");
  if (prompt) button.textContent = "Check your wallet";
  try {
    accounts = await provider.request({ method: prompt ? "eth_requestAccounts" : "eth_accounts" });
  } catch (error) {
    // It's already asking, behind a window they closed or never saw.
    if (error?.code === -32002) ask("Your wallet is already asking", [element("p", { textContent: "Open it from your browser’s toolbar and answer it there." })]);
    else if (prompt && !DECLINED.has(error?.code)) ask("Your wallet didn’t connect", [element("p", { textContent: (error?.message ? `It said “${String(error.message).slice(0, 160)}”. ` : "") + "Open it, make sure it’s unlocked and has an Ethereum account, and try again." })]);
    return; // otherwise they closed the prompt, which is an answer
  } finally {
    button.textContent = state.wallet ? shortened(state.wallet.account) : "Connect wallet";
  }
  if (!accounts?.length) return;
  const changed = (list) => {
    if (state.wallet?.provider !== provider) return;
    list.length ? setWallet({ provider, id, account: list[0] }) : setWallet(null);
  };
  provider.on?.("accountsChanged", changed);
  setWallet({ provider, id, account: accounts[0] });
}

/** Which wallet was used last. Browsers can block storage, and then we just forget. */
function remember(id) {
  try {
    id ? localStorage.setItem("wallet", id) : localStorage.removeItem("wallet");
  } catch {}
}
function remembered() {
  try {
    return localStorage.getItem("wallet");
  } catch {
    return null;
  }
}

function setWallet(wallet) {
  state.wallet = wallet;
  state.change = null;
  news = "";
  Object.assign(state, { positions: {}, balances: Object.fromEntries(tokens.map((t) => [t.name, 0n])), allowances: Object.fromEntries(tokens.map((t) => [t.name, 0n])) });
  remember(wallet?.id);
  $("connect").textContent = wallet ? shortened(wallet.account) : "Connect wallet";
  state.eth = null;
  if (wallet) state.balances = {}; // unknown until read, so nothing claims "you have 0"
  render();
  refresh();
}

$("connect").onclick = () => {
  if (!state.wallet) return connect();
  const address = element("p", { textContent: state.wallet.account });
  address.style.overflowWrap = "anywhere";
  ask("Connected wallet", [address, element("button", { type: "button", className: "quiet", textContent: "Disconnect", onclick: () => ($("wallets").close(), setWallet(null)) })]);
};
$("wallets-close").onclick = () => $("wallets").close();

const BASE = "0x" + cfg.chainId.toString(16);

async function onBase(provider) {
  const current = async () => BigInt(await provider.request({ method: "eth_chainId" })) === BigInt(BASE);
  if (await current()) return;
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: BASE }] });
  } catch (error) {
    if (error.code !== 4902) throw error;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId: BASE, chainName: "Base", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: [cfg.explorer] }],
    });
  }
  if (!(await current())) throw new Error("Your wallet is on another network. Switch it to Base and try again.");
}

// ---- signing -------------------------------------------------------------------

const NOT_STARTED = "Couldn’t reach Base, so nothing was started. Try again in a moment.";

const REASONS = {
  "insufficient collateral": "At today’s price that loan would be over the limit.",
  "insufficient liquidity": "There isn’t enough free in the pool right now.",
  "ERC20: transfer amount exceeds balance": "This wallet doesn’t hold enough.",
  "transferFrom reverted": "This wallet doesn’t hold enough, or the approval didn’t go through.",
};

/** Runs a step without sending it. Endpoints can lag a block behind the last step, so it gets a few tries. */
async function rehearse(step, from) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rpc("eth_call", [{ from, to: step.to, data: step.data }, "latest"]);
    } catch (error) {
      if (!error.refused) throw error;
      if (attempt === 4) {
        const reason = p.revertReason(error.data);
        throw new Error(REASONS[reason] ?? `The contract would refuse this${reason ? ": " + reason : ""}. Nothing was sent.`);
      }
      await pause(1200);
    }
  }
}

/** What a step can change, and the block it was read at. */
const standing = (m, who, token) =>
  noOlder(async () => {
    const [block, position, allowance] = await readAll([
      { to: cfg.multicall, data: p.read.block() },
      { to: cfg.morpho, data: p.read.position(m, who) },
      { to: token, data: p.read.allowance(who, cfg.morpho) },
    ]);
    return { ...p.decodePosition(position), allowance: BigInt(allowance), block: Number(BigInt(block)) };
  });

/** BTC moves while people read. Nobody should open a loan on a price that has gone. */
async function stillSafe(m, who, step) {
  if (step.change.borrow === undefined && !(step.change.collateral < 0n)) return;
  const { b, pos } = await latest(m, who);
  if (step.change.borrow > b.room) throw new Error("Others have borrowed since you started, and there isn’t enough left. Close this and check the new numbers.");
  const ltv = p.ltvAfter(step.change, m, pos, b);
  if (ltv * 100 > p.MAX_LTV + 2) {
    throw new Error(`BTC has moved. This would now make the loan ${percent(ltv, 0)} of your collateral, and the most is ${p.MAX_LTV}%. Close this and check the new numbers.`);
  }
  const rate = step.change.borrow && p.rates(b, step.change.borrow).borrowApy;
  if (ltv > step.change.ltv + 0.02 || rate > step.change.rate + 0.01) throw new Error(`The market has moved since this window opened. The loan would now be ${percent(ltv, 0)} of your collateral, at ${percent(rate)} a year. Close this and check the new numbers.`);
}

// ---- steps on their way ----------------------------------------------------------
// From the moment a wallet is asked until the chain has settled it, a step is "in
// flight". It belongs to the account, not to the dialog: closing the dialog or
// reloading the page doesn't bring a transaction back, so neither may forget it.
// Nothing else is sent for that account until it's settled.
//
// A flight is { id, account, key, say, token, change, before, nonce, hash, at, doubt }.

const memory = new Map(); // account to its flights, for browsers that block storage
let news = ""; // how the last one ended, if nobody was watching

const box = (account) => "flights:" + account.toLowerCase();
const pack = (_, v) => (typeof v === "bigint" ? { n: v.toString() } : v);
const unpack = (_, v) => (v && typeof v === "object" && typeof v.n === "string" ? BigInt(v.n) : v);

function flightsOf(account) {
  const name = box(account);
  const here = memory.get(name) ?? [];
  let stored;
  try {
    stored = JSON.parse(localStorage.getItem(name), unpack) ?? [];
  } catch {
    return here;
  }
  // Read every time, because another tab may have sent something. A request this
  // tab didn't make, or made before a reload, can't be heard from here.
  const list = stored.map((f) => here.find((x) => x.id === f.id) ?? { ...f, doubt: f.doubt || !f.hash });
  memory.set(name, list);
  return list;
}
const flights = () => (state.wallet ? flightsOf(state.wallet.account) : []);

function keep(account, list) {
  memory.set(box(account), list);
  try {
    list.length ? localStorage.setItem(box(account), JSON.stringify(list, pack)) : localStorage.removeItem(box(account));
  } catch {} // storage is blocked, so a reload would forget. Nothing better to do.
}
const others = (f) => flightsOf(f.account).filter((x) => x.id !== f.id);
const track = (f) => keep(f.account, [...others(f), f]);
const settle = (f) => keep(f.account, others(f));

const sentCount = (who, block) => rpc("eth_getTransactionCount", [who, block]).then((n) => Number(BigInt(n)));

/**
 * What became of a step: "done", "failed", "nothing", "liquidated", or null while
 * it's too early to say. Only ever answers from reads that worked, taken at or
 * after the block that matters. A failed read is not evidence of anything.
 */
async function verdict(f) {
  const receipt = f.hash ? await rpc("eth_getTransactionReceipt", [f.hash]) : null;
  if (receipt?.status === "0x0") return "failed";
  const now = await standing(marketFor(f.key), f.account, f.token);
  if (p.took(f.change, f.before, now)) return "done";
  const gone = p.liquidated(f.change, f.before, now) ? "liquidated" : "nothing";
  if (receipt) return now.block >= Number(BigInt(receipt.blockNumber)) ? gone : null;
  // No receipt: still waiting, sped up or cancelled in the wallet, or never sent.
  const waiting = f.hash ? await rpc("eth_getTransactionByHash", [f.hash]) : null;
  const nonce = waiting ? Number(BigInt(waiting.nonce)) : f.nonce;
  // Once this account has used up its place in the queue, it isn't coming.
  const used = await sentCount(f.account, "0x" + now.block.toString(16));
  return used > nonce && Date.now() - f.at > 60_000 ? gone : null;
}

const ENDINGS = {
  failed: "This failed on Base, so nothing changed. Only the network fee was spent.",
  nothing: "This didn’t change anything in the pool. Check your wallet before you try again.",
  liquidated: "Some of this position was liquidated before your step landed, so it didn’t happen. Check Your position.",
};

let looking = false;
async function lookForFlights() {
  if (looking) return;
  looking = true;
  try {
    for (const f of flights()) {
      const end = await verdict(f).catch(() => null);
      if (!end) continue;
      settle(f);
      news = end === "done" ? `“${f.say}” went through.` : `“${f.say}”: ${ENDINGS[end]}`;
      refresh();
    }
  } finally {
    looking = false;
    render();
  }
}

/** Something is on its way, so nothing new starts. Shows them what. */
function waitingOnFlight() {
  if (flights().length === 0) return false;
  $("flight").scrollIntoView({ block: "center" });
  return true;
}

function renderFlight() {
  const [f] = flights();
  $("flight").hidden = !f || Boolean(session);
  if (!f) return;
  put($("flight-text"), f.hash
    ? `“${f.say}” is on its way, and Base hasn’t confirmed it yet. Nothing new can be signed until it’s settled.`
    : f.doubt
      ? `Your wallet was asked to “${f.say}”, and never said whether it did. Look in your wallet’s activity. If it was sent, wait here for it. If it wasn’t, say so.`
      : `Your wallet still has a request open: “${f.say}”. Approve or reject it there.`);
  // Saying "never sent" is their call to make, but not while it's plainly still going on.
  $("flight-drop").hidden = !f.doubt && Date.now() - f.at < 120_000;
  $("flight-look").disabled = looking;
}

$("flight-look").onclick = lookForFlights;
$("flight-drop").onclick = () => {
  const [f] = flights();
  if (f) settle(f);
  news = "";
  refresh();
};

// ---- the signing dialog ------------------------------------------------------------

const DECLINED = new Set([4001, "ACTION_REJECTED"]);
const NOT_SENT = new Set([...DECLINED, 4100, 4200, 4900, 4901, -32602]);
const shortened = (account) => `${account.slice(0, 6)}…${account.slice(-4)}`;

let session = null; // the dialog on screen. A closed one can't touch the page or start a step.

function sign(title, m, steps, done, { terms = "", next = [] } = {}) {
  const { provider, account } = state.wallet;
  const mine = (session = {});
  const open = () => session === mine;
  let at = 0;
  let busy = false;
  let ours = null; // this dialog's own step in flight

  const note = $("signing-note"), start = $("signing-start"), close = $("signing-close");
  const lines = steps.map((s) => element("li", {}, s.say, element("small")));
  const mark = (status, text, hash) => {
    if (!open()) return;
    lines[at].dataset.state = status;
    const small = lines[at].querySelector("small");
    small.textContent = text;
    if (hash) small.append(" ", element("a", { href: `${cfg.explorer}/tx/${hash}`, target: "_blank", rel: "noreferrer", textContent: "See it on Basescan" }));
  };

  /** Asks the wallet to send a step, unless it turns out not to be needed. */
  async function send(step) {
    // Every time, not once: these addresses exist on Ethereum too, so a wallet
    // switched halfway through would sign for the wrong network.
    await onBase(provider);
    mark("checking", "Testing it");
    const token = step.change.allow === undefined ? m.loanToken.address : step.to;
    const before = await standing(m, account, token);
    if (step.change.allow !== undefined && before.allowance >= step.change.allow) return;
    await stillSafe(m, account, step);
    await rehearse(step, account);
    const nonce = await sentCount(account, "pending");
    if (!open()) return;
    const f = { id: crypto.randomUUID(), account, key: m.key, say: step.say, token, change: step.change, before, nonce, hash: null, at: Date.now() };
    track(f);
    ours = f;
    mark("signing", "Confirm it in your wallet");
    try {
      f.hash = await provider.request({ method: "eth_sendTransaction", params: [{ from: account, to: step.to, data: step.data, chainId: BASE }] });
      f.at = Date.now();
      track(f); // even if they'd given up on it: it has been sent now
    } catch (error) {
      if (NOT_SENT.has(error?.code)) {
        settle(f);
        ours = null;
        const broke = state.eth === 0n ? " If it wanted ETH for the network fee, this wallet has none on Base." : "";
        throw new Error((DECLINED.has(error.code) ? "You declined this in your wallet, so it wasn’t sent." : error.message) + broke);
      }
      f.doubt = true; // the wallet failed without saying whether it had sent it
      f.said = String(error?.message ?? "").slice(0, 160);
      track(f);
    }
  }

  /** Waits until the chain has settled the step. Sends nothing, so it's always safe to run again. */
  async function land(f) {
    mark("sending", "Waiting for Base", f.hash);
    // Base makes a block every 0.2 seconds, so a minute is a long time.
    for (const until = Date.now() + (f.hash ? 60_000 : 12_000); Date.now() < until; ) {
      const end = await verdict(f).catch(() => null);
      if (end) {
        settle(f);
        ours = null;
        if (end !== "done") throw new Error(ENDINGS[end]);
        return f.hash;
      }
      if (!open()) return;
      await pause(1500);
    }
    const why = f.hash
      ? "Base hasn’t confirmed this yet. Looking again won’t send it twice."
      : `Your wallet ${f.said ? `said “${f.said}”` : "reported a problem"}, and it may or may not have sent this. Look in your wallet’s activity. If it wasn’t sent, close this and say so on the page.`;
    throw Object.assign(new Error(why), { waiting: true });
  }

  async function go() {
    if (busy || !open()) return;
    busy = true;
    Object.assign(start, { disabled: true, textContent: "Signing" });
    close.textContent = "Stop after this step";
    try {
      while (at < steps.length) {
        if (flightsOf(account).some((f) => f.id !== ours?.id)) throw new Error("An earlier step hasn’t been settled yet. Close this and see to that one first.");
        if (!ours) await send(steps[at]);
        if (!open()) return;
        const hash = ours ? await land(ours) : null;
        if (!open()) return;
        mark("done", hash ? "Done." : "Already done.", hash);
        at++;
      }
      const same = state.wallet?.account === account;
      note.textContent = done + (same ? "" : ` It’s in ${shortened(account)}, which isn’t the account your wallet has open now.`);
      for (const [text, href] of next) note.append(" ", element("a", { href, target: "_blank", textContent: text }), ".");
      start.hidden = true;
      close.textContent = same ? "See your position" : "Close";
      close.onclick = () => (finish(), same && (location.hash = "#position"));
    } catch (error) {
      if (!open()) return;
      mark("failed", error.message);
      note.textContent = at > 0 ? "The steps marked done went through and stay done. Carry on from here, or change them later under Your position." : "";
      Object.assign(start, { disabled: false, textContent: error.waiting ? "Look again" : "Try again" });
      if (!$("signing").contains(document.activeElement)) start.focus(); // it was switched off while it had the keyboard
      close.textContent = "Close";
    } finally {
      busy = false;
      refresh();
    }
  }

  function finish() {
    if (!open()) return;
    session = null;
    state.change = null;
    $("signing").close();
    refresh();
  }

  news = "";
  $("signing-title").textContent = title;
  say($("signing-terms"), terms);
  $("signing-steps").replaceChildren(...lines);
  note.textContent = (steps.length === 1 ? "Your wallet will ask you once." : `Your wallet will ask you ${steps.length} times.`) + ` Everything is tested first, and signed by ${shortened(account)}.`;
  Object.assign(start, { hidden: false, disabled: false, textContent: "Start signing", onclick: go });
  Object.assign(close, { textContent: "Cancel", onclick: finish });
  $("signing").oncancel = finish;
  if (!$("signing").open) $("signing").showModal();
}

// ---- putting it on the page ------------------------------------------------------

function fill(input, text) {
  if (document.activeElement !== input && input.value !== text) input.value = text;
  const dots = input.value.split(/[.,]/).length - 1; // narrower than a digit
  input.style.width = Math.max(2, input.value.length - dots * 0.55) + 0.25 + "ch";
}

function submitButton(button, ready, text) {
  const waiting = !state.books;
  button.textContent = state.wallet || waiting ? text : "Connect wallet";
  button.disabled = waiting || (Boolean(state.wallet) && !ready);
}

const TITLES = { borrow: "Borrow euros or dollars against Bitcoin", lend: "Lend euros, dollars or BTC", position: "Your position" };

function render() {
  put($("heading"), TITLES[state.tab]);
  document.title = `${TITLES[state.tab]} | interest.fred.cash`;
  for (const tab of ["borrow", "lend", "position"]) {
    $("view-" + tab).hidden = state.tab !== tab;
    const link = document.querySelector(`nav a[href="#${tab}"]`);
    state.tab === tab ? link.setAttribute("aria-current", "page") : link.removeAttribute("aria-current");
  }
  $("notice").hidden = !readings.failed && !news;
  put($("notice"), !readings.failed
    ? news
    : `Couldn’t read the pools${readings.ok ? " just now, so these numbers may be out of date" : ""}. This page keeps trying. If you can’t wait, you can manage euro and dollar loans with the same wallet at app.morpho.org.`);
  // Until they have something in the pool, whoever is about to sign can still read this first.
  const settled = Object.values(state.positions).some((x) => x.borrowShares > 0n || x.supplyShares > 0n);
  for (const el of document.querySelectorAll(".newcomer")) el.hidden = settled;
  renderFlight();
  ({ borrow: renderBorrow, lend: renderLend, position: renderPosition })[state.tab]();
}

/** After any change to a form: shows it, and keeps it in the address, so a reload or a shared link brings it back. */
function typed() {
  clearTimeout(typed.timer); // browsers object to an address that changes with every step of a slider
  typed.timer = setTimeout(() => {
    const f = state[state.tab];
    if (!f) return;
    const q = new URLSearchParams([[state.tab, f.amount], ["asset", f.asset]]);
    if (state.tab === "borrow") f.pinned === "ltv" ? q.set("ltv", Math.round(f.ltv)) : q.set("with", f.collateral);
    window.history.replaceState(null, "", "#" + q);
  }, 400);
  render();
}

const on = (id, type, change) =>
  $(id).addEventListener(type, (event) => {
    change(event.target.value);
    typed();
  });
on("borrow-amount", "input", (v) => (state.borrow.amount = v));
on("borrow-asset", "change", (v) => {
  const wasBTC = state.borrow.asset === "BTC";
  if (wasBTC !== (v === "BTC")) state.borrow.amount = v === "BTC" ? "0.1" : "5000";
  Object.assign(state.borrow, { asset: v, pinned: "ltv", ltv: Math.min(p.MAX_LTV, Math.round(state.borrow.ltv)) });
});
on("borrow-ltv", "input", (v) => Object.assign(state.borrow, { ltv: Number(v), pinned: "ltv" }));
on("borrow-collateral", "input", (v) => Object.assign(state.borrow, { collateral: v, pinned: "collateral" }));
on("lend-amount", "input", (v) => (state.lend.amount = v));
on("lend-asset", "change", (v) => {
  const wasBTC = state.lend.asset === "BTC";
  if (wasBTC !== (v === "BTC")) state.lend.amount = v === "BTC" ? "0.1" : "1000";
  state.lend.asset = v;
});

// Nobody signs on old numbers: read again, then plan from what comes back.
document.querySelector("#view-borrow form").onsubmit = async (event) => {
  event.preventDefault();
  if (!state.wallet) return connect();
  if (waitingOnFlight()) return;
  $("borrow-go").disabled = true;
  if (!(await refresh())) return ($("borrow-problem").textContent = NOT_STARTED);
  const q = borrowing();
  if (q.problem || q.unread || !q.loan) return;
  const steps = p.planBorrow(cfg, q.m, q.collateral, q.loan, state.wallet.account, state.allowances[q.m.collateralToken.name]);
  const { borrowApy } = p.rates(q.b, q.loan);
  Object.assign(steps.at(-1).change, { ltv: q.ltv, rate: borrowApy }); // what the window promises
  const falls = q.m.collateral === "BTC" ? "falls" : "rises";
  sign(`Borrow ${amount(q.loan, q.m.loanToken)}`, q.m, steps, `Done. ${amount(q.loan, q.m.loanToken)} is in your wallet, on Base.`, {
    terms: `You pay **${percent(borrowApy)}** a year, and that varies. Your loan can be closed if BTC ${falls} ${percent(Math.abs(q.liquidation / q.b.btc - 1), 0)}, to **${money(q.m, q.liquidation)}**. Network fees are usually under a cent.`,
    next: q.m.loan === "BTC" ? [] : [["How to get it into a bank account", "how#bank"], ["How to pay it back", "how#repay"]],
  });
};
document.querySelector("#view-lend form").onsubmit = async (event) => {
  event.preventDefault();
  if (!state.wallet) return connect();
  if (waitingOnFlight()) return;
  $("lend-go").disabled = true;
  if (!(await refresh())) return ($("lend-problem").textContent = NOT_STARTED);
  const q = lending();
  if (q.problem || unread(q.m) || !q.units) return;
  const steps = p.planLend(cfg, q.m, q.units, state.wallet.account, state.allowances[q.m.loanToken.name]);
  sign(`Lend ${amount(q.units, q.m.loanToken)}`, q.m, steps, "Done. It’s in the pool, and earns while someone is borrowing.", {
    terms: `You earn **${percent(p.rates(q.b, 0n, q.units).lendApy)}** a year, and that varies. You can lose money if BTC ${q.m.collateral === "BTC" ? "falls too fast or cbBTC stops being worth one BTC" : "rises too fast"}. If the whole pool is out on loan, you wait to withdraw. Network fees are usually under a cent.`,
  });
};

$("look").onsubmit = (event) => {
  event.preventDefault();
  const address = p.findAddress($("look-address").value);
  $("look-problem").textContent = address ? "" : "There isn’t a full address in that. It starts with 0x and has 40 more letters and numbers.";
  if (!address) return;
  $("look-said").textContent = ""; // so the answer is new, even for the same address
  $("look-address").blur();
  location.hash === "#position=" + address ? refresh() : (location.hash = "position=" + address);
};

// Another tab sent something, or settled it.
addEventListener("storage", (event) => event.key?.startsWith("flights:") && render());

/**
 * Links like #borrow=5000&asset=USDC&ltv=40 fill the form, with=0.3 puts up that
 * much, and #position=0x… looks an address up. They never sign anything.
 */
function route() {
  const q = new URLSearchParams(location.hash.slice(1));
  state.tab = only ? "position" : ["borrow", "lend", "position"].find((t) => q.has(t)) ?? "borrow";
  state.change = null;
  news = "";
  const address = q.get("position") ?? "";
  if (!p.isAddress(address)) state.look = null;
  else if (state.look?.account !== address) state.look = { account: address, positions: null };
  const form = state[state.tab];
  if (form && q.get(state.tab)) {
    if (marketFor(q.get("asset"))) form.asset = q.get("asset");
    const written = /^[\d.,\s€$]{1,20}$/;
    if (written.test(q.get(state.tab))) form.amount = q.get(state.tab);
    const ltv = Number(q.get("ltv"));
    if (state.tab === "borrow") {
      if (written.test(q.get("with") ?? "")) Object.assign(form, { collateral: q.get("with"), pinned: "collateral" });
      else Object.assign(form, { ltv: ltv >= 1 && ltv <= p.MAX_LTV ? ltv : Math.min(p.MAX_LTV, Math.round(form.ltv)), pinned: "ltv" });
    }
  }
  render();
}

$("contract").href = `${cfg.explorer}/address/${cfg.morpho}`;
$("connect").disabled = false; // until now, pressing it would have done nothing
addEventListener("hashchange", () => {
  route();
  if (state.look && !state.look.positions) refresh();
});
addEventListener("resize", render);
route();
await refresh();
setInterval(() => document.hidden || refresh(), 15_000);
document.addEventListener("visibilitychange", () => document.hidden || refresh()); // numbers go stale in a background tab

// Pick up where they left off, without a prompt.
const last = remembered();
if (last) {
  await pause(200); // wallets announce themselves a moment after load
  const wallet = available().find((w) => w.id === last);
  if (wallet) use(wallet, false);
}
