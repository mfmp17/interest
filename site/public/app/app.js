// The page: reads the pool from Base, draws the gauge, and walks a wallet
// through signing. What gets signed is built in pool.js.

import * as p from "./pool.js";

const $ = (id) => document.getElementById(id);
const cfg = p.loadConfig(await (await fetch("markets.json")).json());
const marketFor = (asset) => cfg.markets.find((m) => m.key === asset);
const tokens = Object.values(cfg.tokens);

const state = {
  tab: "borrow",
  borrow: { asset: "USDC", amount: "5000", collateral: "", ltv: p.DEFAULT_LTV, pinned: "ltv" },
  lend: { asset: "USDC", amount: "1000" },
  change: null, // the edit open on the position tab: { kind, key, text }
  books: null,
  wallet: null, // { provider, account, id }
  positions: {},
  balances: {},
  allowances: {},
};

// ---- words and numbers -------------------------------------------------------

const number = (v, places = 0) => new Intl.NumberFormat("en-US", { maximumFractionDigits: places }).format(v);
const short = (v) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
const percent = (v, places = 2) => (v * 100).toFixed(places) + "%";
const stable = (m) => (m.loan === "BTC" ? m.collateral : m.loan);
const money = (m, v, places = 0) => ({ USDC: "$", EURC: "€" })[stable(m)] + number(v, places);
const places = (token) => (token.decimals === 8 ? 8 : 2);
const amount = (units, token) => `${number(p.toNumber(units, token.decimals), places(token))} ${token.name}`;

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

function element(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}

/** Fills el with text, setting **bold** parts in <b>. Never parses HTML. */
function say(el, text) {
  el.replaceChildren(...text.split("**").map((part, i) => (i % 2 ? element("b", { textContent: part }) : part)));
}

// ---- reading Base --------------------------------------------------------------

let endpoint = 0; // the last one that answered

async function rpc(method, params) {
  let cause;
  for (let i = 0; i < cfg.rpc.length; i++) {
    const n = (endpoint + i) % cfg.rpc.length;
    try {
      const response = await fetch(cfg.rpc[n], {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(8000),
      });
      const { result, error } = await response.json();
      if (error) {
        // A contract refusing is an answer. Anything else is this endpoint's trouble.
        const data = typeof error.data === "string" ? error.data : error.data?.data;
        const refused = Boolean(data) || /revert/i.test(error.message);
        throw Object.assign(new Error(error.message), { refused, data });
      }
      endpoint = n;
      return result;
    } catch (error) {
      if (error.refused) throw error;
      cause = error;
    }
  }
  throw new Error("Couldn’t reach Base. Check your connection.", { cause });
}

async function readAll(calls) {
  const reply = await rpc("eth_call", [{ to: cfg.multicall, data: p.encodeMulticall(calls) }, "latest"]);
  const out = p.decodeMulticall(reply);
  if (out.length !== calls.length || out.some((r) => !r.ok)) throw new Error("Base sent an incomplete reply.");
  return out.map((r) => r.data);
}

const readings = { ok: false, failed: false };

let newest = 0; // the latest block any answer has come from

/** An endpoint is several machines, some a little behind. This asks again until the answer isn't older than one already seen. */
async function noOlder(read) {
  for (let i = 0; i < 12; i++) {
    const answer = await read();
    if (answer.block >= newest) {
      newest = answer.block;
      return answer;
    }
    await pause(400);
  }
  throw new Error("Base’s endpoints are out of step with each other. Try again in a moment.");
}

/** Reads everything on screen. True if it worked. */
async function refresh() {
  const who = state.wallet?.account;
  const calls = [{ to: cfg.multicall, data: p.read.timestamp() }, { to: cfg.multicall, data: p.read.block() }];
  for (const m of cfg.markets) {
    calls.push(...marketReads(m));
    if (who) calls.push({ to: cfg.morpho, data: p.read.position(m, who) });
  }
  if (who) {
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
    const found = {}, positions = {}, balances = {}, allowances = {};
    for (const m of cfg.markets) {
      found[m.key] = decodeReads(next(), next(), next());
      if (who) positions[m.key] = p.decodePosition(next());
    }
    if (who) for (const t of tokens) (balances[t.name] = BigInt(next())), (allowances[t.name] = BigInt(next()));
    const rates = await readAll(cfg.markets.map((m) => ({ to: m.irm, data: p.read.rate(m, found[m.key].raw) })));
    if (who !== state.wallet?.account) return false; // the wallet changed while we were asking
    state.books = Object.fromEntries(
      cfg.markets.map((m, i) => [m.key, p.book(m, found[m.key].raw, BigInt(rates[i]), found[m.key].target, found[m.key].price, now)]),
    );
    Object.assign(state, { positions, balances, allowances });
    Object.assign(readings, { ok: true, failed: false });
  } catch {
    readings.failed = true;
  }
  render();
  if (flights().length > 0 && !session) lookForFlights();
  return !readings.failed;
}

const marketReads = (m) => [
  { to: cfg.morpho, data: p.read.market(m) },
  { to: m.oracle, data: p.read.price() },
  { to: m.irm, data: p.read.target(m) },
];

function decodeReads(market, price, target) {
  if (BigInt(price) === 0n) throw new Error("The price feed isn’t answering.");
  return { raw: p.decodeMarket(market), price: BigInt(price), target: BigInt(target) };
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

// ---- the gauge -----------------------------------------------------------------

const gauge = Object.fromEntries(
  ["water", "scale", "mark-now", "mark-level"].map((c) => [c, document.querySelector(".gauge ." + c)]),
);

function ticks(max) {
  const rough = max / 6;
  const size = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((n) => n * size).find((n) => n >= rough);
  return { step, minor: step / 5 };
}

/** now: today's price, or null. level: where the water stands. above: it comes down from the top. */
function drawGauge({ max, now, nowText, level, levelText, above = false, calm = false, unit }) {
  const height = gauge.scale.clientHeight;
  const at = (v) => (1 - Math.min(1, Math.max(0, v / max))) * 100;
  const px = (v) => (at(v) / 100) * height;

  const wet = level !== null;
  gauge.water.classList.toggle("above", above);
  gauge.water.hidden = !wet;
  if (wet) gauge.water.style.height = above ? `calc(var(--top) + ${at(level)}%)` : `${100 - at(level)}%`;

  const mark = (el, v, big, small) => {
    el.hidden = v === null;
    if (v === null) return;
    el.style.top = at(v) + "%";
    el.querySelector("b").textContent = big;
    el.querySelector("span").textContent = small;
  };
  mark(gauge["mark-now"], now, nowText, "BTC now");
  mark(gauge["mark-level"], level, ...(wet ? levelText : ["", ""]));
  gauge["mark-level"].classList.toggle("above", above);
  gauge["mark-level"].classList.toggle("calm", calm);
  // Close to liquidation the two labels would collide, so today's price steps aside.
  const close = wet && now !== null && Math.abs(px(now) - px(level)) < 34;
  gauge["mark-now"].classList.toggle("lifted", close && !above);
  gauge["mark-now"].classList.toggle("sunk", close && above);

  const taken = [];
  if (now !== null) taken.push([px(now) - 34, px(now) + 34]);
  if (wet) taken.push(above ? [px(level) - 64, px(level)] : [px(level), px(level) + 64]);
  const { step, minor } = ticks(max);
  const marks = [];
  for (let i = 0; i * minor <= max * 1.0001; i++) {
    const v = i * minor;
    const major = i % 5 === 0;
    const tick = element("div", { className: major ? "tick major" : "tick" });
    tick.style.top = at(v) + "%";
    const clear = taken.every(([a, b]) => px(v) < a - 8 || px(v) > b + 8);
    if (major && v > 0 && clear && px(v) > 6) tick.append(element("span", { textContent: unit(v, step) }));
    marks.push(tick);
  }
  gauge.scale.replaceChildren(...marks);
}

function drawPrice(m, b, liquidation) {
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
  drawGauge({
    max: 100,
    now: null,
    level: b.used * 100,
    levelText: [percent(b.used, 1), "lent out"],
    calm: true,
    unit: (v) => number(v) + "%",
  });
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
  const out = { m, b, loan: 0n, collateral: 0n, joined: h.debt > 0n, unread: unread(m), problem: "" };
  try {
    out.loan = p.parseAmount(f.amount, m.loanToken.decimals);
    if (f.pinned === "ltv") {
      const needed = p.collateralFor(h.debt + out.loan, f.ltv, b.price);
      out.collateral = needed > h.collateral ? tidyUp(needed - h.collateral, m.collateralToken) : 0n;
      f.collateral = p.toDecimal(out.collateral, m.collateralToken.decimals);
    } else {
      out.collateral = p.parseAmount(f.collateral, m.collateralToken.decimals);
    }
  } catch (error) {
    return { ...out, problem: error.message };
  }
  out.owed = h.debt;
  out.ltv = p.loanToValue(h.debt + out.loan, h.collateral + out.collateral, b.price);
  if (f.pinned === "collateral" && Number.isFinite(out.ltv) && out.ltv > 0) f.ltv = out.ltv * 100;
  out.liquidation = Number.isFinite(out.ltv) ? p.liquidationPrice(m, out.ltv, b.btc) : null;

  const balance = state.balances[m.collateralToken.name];
  if (out.loan > b.room) {
    out.empty = m.loan === "BTC" && b.free <= 1000n; // the dust that opened the market
    out.problem = out.empty
      ? "Nobody is lending BTC here yet, so there’s none to borrow."
      : `Only ${pooled(b.room, m)} can be borrowed at once right now. More would set the rate climbing every day.`;
  } else if (out.loan > 0n && out.ltv * 100 > p.MAX_LTV + 0.01) {
    out.problem = Number.isFinite(out.ltv)
      ? `${out.joined ? "With what you already owe, the" : "That"} loan would be ${percent(out.ltv, 0)} of what you’re putting up. The most is ${p.MAX_LTV}%, so put up more or borrow less.`
      : `Put up some ${m.collateralToken.name} to borrow against.`;
  } else if (state.wallet && balance < out.collateral) {
    out.problem = `This wallet has ${amount(balance, m.collateralToken)}, and this needs ${amount(out.collateral, m.collateralToken)}.`;
  }
  return out;
}

function renderBorrow() {
  const f = state.borrow;
  const q = borrowing();
  const { m, b } = q;
  fill($("borrow-amount"), f.amount);
  fill($("borrow-collateral"), f.collateral);
  $("borrow-asset").value = f.asset;
  $("borrow-collateral-name").textContent = m.collateral;
  $("borrow-ltv").value = Math.min(p.MAX_LTV, f.ltv);
  $("borrow-problem").textContent = q.problem || "";
  $("borrow-empty").hidden = !q.empty;
  submitButton($("borrow-go"), b && q.loan > 0n && !q.problem && !q.unread, !b ? "Reading the pool" : q.unread ? "Reading your wallet" : `Borrow ${amount(q.loan, m.loanToken)}`);
  if (!b) return;

  const kind = m.collateral === "BTC" ? "BTC is" : "dollars are";
  const size = Number.isFinite(q.ltv) && q.ltv > 0 ? q.ltv * 100 : f.ltv;
  say($("borrow-ltv-text"), `${q.joined ? "With what you already owe, the" : "Your"} loan is **${Math.round(size)}%** of what your ${kind} worth`);
  if (q.unread) {
    say($("borrow-danger"), "Checking whether this wallet already has a loan here.");
  } else if (q.liquidation) {
    const move = Math.abs(q.liquidation / b.btc - 1);
    say(
      $("borrow-danger"),
      `If BTC ${m.collateral === "BTC" ? "falls" : "rises"} ${percent(move, 0)}, to **${money(m, q.liquidation)}**, your ${kind} sold to repay the loan, and you lose a further ${percent(p.penalty(m), 1)} as a penalty.` +
        (q.joined ? ` That counts the ${amount(q.owed, m.loanToken)} you already owe.` : ""),
    );
  } else {
    say($("borrow-danger"), "");
  }
  // Quoted as it will be once this loan is out, which matters in a small pool.
  const { borrowApy, used: after } = p.rates(b, q.loan < b.room ? q.loan : b.room);
  const yearly = p.toNumber(q.loan, m.loanToken.decimals) * borrowApy;
  const cost = m.loan === "BTC" ? `${number(yearly, 6)} BTC` : money(m, yearly, 2);
  say($("borrow-cost"), `You pay **${percent(borrowApy)} a year**, about ${cost} at that rate. ${after > 0.9 ? "More than 90% of the pool is out on loan, so it’s climbing every day until that changes." : "It’s variable, and it climbs every day that more than 90% of the pool is out on loan."}`);
  drawPrice(m, b, q.unread ? null : q.liquidation);
}

// ---- lend ----------------------------------------------------------------------

function lending() {
  const m = marketFor(state.lend.asset);
  const b = state.books?.[m.key];
  if (!b) return { m };
  const out = { m, b, units: 0n, problem: "" };
  try {
    out.units = p.parseAmount(state.lend.amount, m.loanToken.decimals);
  } catch (error) {
    return { ...out, problem: error.message };
  }
  const balance = state.balances[m.loanToken.name];
  if (state.wallet && balance < out.units) out.problem = `This wallet has ${amount(balance, m.loanToken)}.`;
  return out;
}

function renderLend() {
  const q = lending();
  const { m, b } = q;
  fill($("lend-amount"), state.lend.amount);
  $("lend-asset").value = state.lend.asset;
  $("lend-problem").textContent = q.problem || "";
  submitButton($("lend-go"), b && q.units > 0n && !q.problem && !unread(m), !b ? "Reading the pool" : unread(m) ? "Reading your wallet" : `Lend ${amount(q.units, m.loanToken)}`);
  if (!b) return;
  const { lendApy } = p.rates(b, 0n, q.units);
  const yearly = p.toNumber(q.units, m.loanToken.decimals) * lendApy;
  const earned = m.loan === "BTC" ? `${number(yearly, 6)} BTC` : money(m, yearly, 2);
  say($("lend-earn"), `You earn **${percent(lendApy)} a year**, about ${earned} at that rate. Borrowers set the rate, so it moves and isn’t guaranteed.`);
  say($("lend-exit"), `${percent(b.used, 1)} of the pool is out on loan. **${pooled(b.free, m)}** can be withdrawn right now. If it’s all lent out, you wait for borrowers to repay.`);
  const against = m.collateral === "BTC" ? "BTC" : "dollars";
  say($("lend-risk"), `Every loan is backed by ${against} worth more than the debt. If BTC moves too fast for loans to be closed in time, lenders share the loss.`);
  drawLentOut(b);
}

// ---- position ------------------------------------------------------------------

const CHANGES = {
  repay: { verb: "Repay", token: (m) => m.loanToken, all: true },
  add: { verb: "Add", token: (m) => m.collateralToken },
  take: { verb: "Take out", token: (m) => m.collateralToken, all: true },
  withdraw: { verb: "Withdraw", token: (m) => m.loanToken, all: true },
};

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
    if (!all) units = p.parseAmount(text, token.decimals);
  } catch (error) {
    return { problem: error.message };
  }
  if (!all && units === 0n) return {};
  const lacking = (needed) => `This wallet has ${amount(balance, token)}, and this needs ${amount(needed, token)}.`;

  if (kind === "repay") {
    const whole = all || units >= h.debt;
    const needed = whole ? p.repayAllowance(h.debt) : units;
    if (balance < (whole ? h.debt : units)) return { problem: lacking(needed) };
    return { steps: p.planRepay(cfg, m, pos, h.debt, whole ? null : units, who, allowance), done: whole ? "The loan is repaid. You can take your collateral out." : "Repaid." };
  }
  if (kind === "add") {
    if (balance < units) return { problem: lacking(units) };
    return { steps: p.planBorrow(cfg, m, units, 0n, who, allowance), done: "Added to your collateral." };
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
    return { steps: p.planTakeCollateral(cfg, m, out, who), done: "It’s back in your wallet." };
  }
  const whole = all || units >= h.lent;
  const wanted = whole ? h.lent : units;
  if (wanted > b.free) return { problem: `Only ${amount(b.free, token)} is free right now, and the rest is out on loan. Take that now and the rest as borrowers repay.` };
  return { steps: p.planWithdrawLent(cfg, m, pos, whole ? null : units, who), done: "It’s back in your wallet." };
}

let drawnPosition = ""; // so a refresh doesn't take the cursor away from someone typing

function renderPosition() {
  const list = $("position-list");
  const first = state.books?.USDC;
  if (!first) return;
  if (!state.wallet) {
    drawnPosition = "";
    list.replaceChildren(
      element("p", { className: "sentence", textContent: "See what you owe and what you’ve lent" }),
      element("button", { type: "button", className: "go", textContent: "Connect wallet", onclick: connect }),
    );
    return drawPrice(marketFor("USDC"), first, null);
  }
  if (cfg.markets.some(unread)) {
    drawnPosition = "";
    list.replaceChildren(
      element("p", { className: "sentence", textContent: readings.failed ? "Couldn’t read this wallet’s loans" : "Reading this wallet’s loans" }),
      element("p", { className: "fact", textContent: readings.failed ? "That doesn’t mean there aren’t any. This page keeps trying." : "" }),
    );
    return drawPrice(marketFor("USDC"), first, null);
  }

  let nearest = null;
  const blocks = [];
  for (const m of cfg.markets) {
    const b = state.books[m.key];
    const h = p.holdings(m, state.positions[m.key], b);
    if (h.debt > 0n || h.collateral > 0n) {
      const facts = [];
      if (h.debt > 0n) {
        const move = h.health > 1 ? Math.abs(h.liquidation / b.btc - 1) : 0;
        if (!nearest || move < nearest.move) nearest = { m, b, move, liquidation: h.liquidation };
        facts.push(`The loan is ${percent(h.ltv, 0)} of your collateral. You’re liquidated if BTC ${m.collateral === "BTC" ? "falls" : "rises"} ${percent(move, 0)}, to **${money(m, h.liquidation)}**.`);
        facts.push(`It costs ${percent(b.borrowApy)} a year today${b.used > 0.9 ? ", and that’s climbing every day because more than 90% of the pool is out on loan" : ""}.`);
      }
      const title = h.debt > 0n ? `You owe ${amount(h.debt, m.loanToken)} against ${amount(h.collateral, m.collateralToken)}` : `You have ${amount(h.collateral, m.collateralToken)} in, and no loan`;
      blocks.push(holding(m, title, facts, h.debt > 0n ? ["repay", "add", "take"] : ["take"]));
    }
    if (h.lent > 0n) {
      blocks.push(holding(m, `You’re lending ${amount(h.lent, m.loanToken)}`, [`It earns ${percent(b.lendApy)} a year today.`], ["withdraw"]));
    }
  }
  drawPrice(nearest?.m ?? marketFor("USDC"), nearest?.b ?? first, nearest?.liquidation ?? null);

  if (list.contains(document.activeElement) && document.activeElement.matches("input") && drawnPosition === changeKey()) return;
  drawnPosition = changeKey();
  if (blocks.length === 0) {
    blocks.push(
      element("p", { className: "sentence", textContent: "Nothing borrowed or lent from this wallet" }),
      element("p", { className: "row" }, element("a", { href: "#borrow", textContent: "Borrow against BTC" }), element("a", { href: "#lend", textContent: "Lend dollars" })),
    );
  }
  list.replaceChildren(...blocks);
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
  block.append(row);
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
  const go = element("button", { type: "submit", className: "go", textContent: c.verb });
  const update = () => {
    const plan = planChange(m);
    problem.textContent = plan.problem || "";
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
  const form = element("form", { className: "change" }, element("p", {}, c.verb + " ", input, " " + token.name), problem, row);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const change = state.change;
    if (waitingOnFlight()) return;
    if (!(await refresh())) return (problem.textContent = NOT_STARTED);
    if (state.change !== change) return; // they moved on while it was reading
    const plan = update();
    if (plan.steps) sign(`${c.verb} ${change.all ? "everything" : `${change.text} ${token.name}`}`, m, plan.steps, plan.done);
  };
  update();
  return form;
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

async function connect() {
  const found = available();
  if (found.length === 0) {
    return ask("No wallet found in this browser", [
      element("p", { textContent: "Install one, like Rabby, MetaMask or Coinbase Wallet, then reload this page. On a phone, open this page in your wallet’s own browser." }),
    ]);
  }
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
  try {
    accounts = await provider.request({ method: prompt ? "eth_requestAccounts" : "eth_accounts" });
  } catch {
    return; // they closed the prompt, which is an answer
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
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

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
  $("flight-text").textContent = f.hash
    ? `“${f.say}” is on its way, and Base hasn’t confirmed it yet. Nothing new can be signed until it’s settled.`
    : f.doubt
      ? `Your wallet was asked to “${f.say}”, and never said whether it did. Look in your wallet’s activity. If it was sent, wait here for it. If it wasn’t, say so.`
      : `Your wallet still has a request open: “${f.say}”. Approve or reject it there.`;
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

function sign(title, m, steps, done) {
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
        throw new Error(DECLINED.has(error.code) ? "You declined this in your wallet, so it wasn’t sent." : error.message);
      }
      f.doubt = true; // the wallet failed without saying whether it had sent it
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
      : "Your wallet reported a problem, and it may or may not have sent this. Look in your wallet’s activity. If it wasn’t sent, close this and say so on the page.";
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
      start.hidden = true;
      close.textContent = same ? "See your position" : "Close";
      close.onclick = () => (finish(), same && (location.hash = "#position"));
    } catch (error) {
      if (!open()) return;
      mark("failed", error.message);
      note.textContent = at > 0 ? "The steps marked done went through and stay done. Carry on from here, or change them later under Your position." : "";
      Object.assign(start, { disabled: false, textContent: error.waiting ? "Look again" : "Try again" });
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
  const dots = input.value.split(".").length - 1; // narrower than a digit
  input.style.width = Math.max(2, input.value.length - dots * 0.55) + 0.25 + "ch";
}

function submitButton(button, ready, text) {
  const waiting = !state.books;
  button.textContent = state.wallet || waiting ? text : "Connect wallet";
  button.disabled = waiting || (Boolean(state.wallet) && !ready);
}

function render() {
  for (const tab of ["borrow", "lend", "position"]) {
    $("view-" + tab).hidden = state.tab !== tab;
    const link = document.querySelector(`nav a[href="#${tab}"]`);
    state.tab === tab ? link.setAttribute("aria-current", "page") : link.removeAttribute("aria-current");
  }
  $("notice").hidden = !readings.failed && !news;
  $("notice").textContent = !readings.failed
    ? news
    : readings.ok
      ? "Couldn’t reach Base just now, so these numbers may be out of date. Trying again."
      : "Couldn’t reach Base. Check your connection. This page keeps trying.";
  renderFlight();
  ({ borrow: renderBorrow, lend: renderLend, position: renderPosition })[state.tab]();
}

const on = (id, type, change) =>
  $(id).addEventListener(type, (event) => {
    change(event.target.value);
    render();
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
  sign(`Borrow ${amount(q.loan, q.m.loanToken)}`, q.m, steps, `Done. ${amount(q.loan, q.m.loanToken)} is in your wallet.`);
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
  sign(`Lend ${amount(q.units, q.m.loanToken)}`, q.m, steps, "Done. It’s earning from the next block.");
};

// Another tab sent something, or settled it.
addEventListener("storage", (event) => event.key?.startsWith("flights:") && render());

/** Links like #borrow=5000&asset=USDC&ltv=40 fill the form. They never sign anything. */
function route() {
  const q = new URLSearchParams(location.hash.slice(1));
  state.tab = ["borrow", "lend", "position"].find((t) => q.has(t)) ?? "borrow";
  state.change = null;
  news = "";
  const form = state[state.tab];
  if (form && q.get(state.tab)) {
    if (marketFor(q.get("asset"))) form.asset = q.get("asset");
    if (/^[\d.]{1,20}$/.test(q.get(state.tab))) form.amount = q.get(state.tab);
    const ltv = Number(q.get("ltv"));
    if (state.tab === "borrow" && ltv >= 1 && ltv <= p.MAX_LTV) Object.assign(form, { ltv, pinned: "ltv" });
  }
  render();
}

$("contract").href = `${cfg.explorer}/address/${cfg.morpho}`;
addEventListener("hashchange", route);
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
