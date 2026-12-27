// Drives the real page in headless Chrome against a simulated Base and a wallet
// that misbehaves on request. Needs Chrome: `node --test page.test.mjs`.
import { describe as suite, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { ME, browser, cfg, chromePath, clone, describe, serve, world } from "./testdata/browser.mjs";

const opts = { skip: chromePath ? false : "Chrome isn't installed (set CHROME to its path)", timeout: 40_000 };
const BTC = cfg.tokens.BTC.address.toLowerCase(), USDC = cfg.tokens.USDC.address.toLowerCase();
let chrome;

/** Opens the page on a fresh world, connects the wallet unless told not to, and hands both to the test. */
async function visit(hash, set, run, { wallet = true } = {}) {
  const s = world();
  s.bal[BTC + ME] = 100_000_000n;
  set?.(s);
  const server = await serve(s);
  const url = `http://127.0.0.1:${server.address().port}/`;
  const pg = await chrome.page(url, { hash });
  const text = pg.text;
  const app = {
    ...pg, s, url,
    wallet: (mode) => pg.ev(`window.auto = ${mode.startsWith("(") ? mode : JSON.stringify(mode)}`),
    ready: () => pg.until(`/^(Borrow|Lend) \\d/.test(document.querySelector("section:not([hidden]) .go").textContent) && !document.querySelector("section:not([hidden]) .go").disabled`),
    open: async () => (await pg.click("section:not([hidden]) .go"), pg.until(`document.querySelector("#signing").open`)),
    start: () => pg.click("#signing-start"),
    rest: () => pg.until(`document.querySelector("#signing-start").hidden || !document.querySelector("#signing-start").disabled`, 20_000),
    button: () => text("#signing-start"),
    note: () => text("#signing-note"),
    steps: () => text("#signing-steps"),
    sent: (name) => s.sent.map(describe).map((d) => d.split(" ")[0]).filter((n) => !name || n === name),
    sign: async () => (await app.open(), await app.start(), await app.rest()),
    connect: async () => {
      await pg.until(`document.querySelector(".tick")`); // the first read is in
      await pg.click("#connect");
      await pg.until(`/0x1111/.test(document.querySelector("#connect").textContent)`);
    },
    banner: () => pg.until(`!document.querySelector("#flight").hidden && document.querySelector("#flight-text").textContent`),
    // Asks again until there's an answer, as a person would. A press does nothing while the page is already looking.
    look: () => pg.until(`document.querySelector("#flight").hidden || (document.querySelector("#flight-look").click(), false)`),
    press: (label) => pg.ev(`[...document.querySelectorAll("#position-list button")].find((b) => b.textContent === ${JSON.stringify(label)}).click()`),
  };
  try {
    if (wallet) await app.connect();
    await run(app);
    assert.deepEqual(pg.logs, []);
    assert.deepEqual(await pg.ev("window.violations"), [], "blocked by the content policy");
  } finally {
    pg.close();
    server.closeAllConnections();
    server.close();
  }
}

/** Gives a wallet a loan it already had before this page was opened. */
const owing = (s, debt, collateral, who = ME) => {
  const pos = s.position("USDC", who);
  Object.assign(pos, { collateral, borrowShares: debt * 1_000_000n });
  s.markets.USDC.borrowShares += pos.borrowShares;
  s.markets.USDC.borrow += debt;
};
const usd = (n) => BigInt(n) * 1_000_000n;
const borrowing = (mode) => `(tx) => (tx.data.startsWith("0x50d8cd4b") ? "${mode}" : "ok")`; // only the borrow misbehaves
const close = (got, want) => assert.ok(got >= want && got <= want + 10n, `${got} is not ${want}`);

// A few at a time: each has its own page and its own world.
suite("the page", { concurrency: 4 }, () => {
before(async () => chromePath && (chrome = await browser()));
after(() => chrome?.kill());

test("an ordinary loan takes three signatures and ends in the position", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    await a.wallet("ok");
    await a.open();
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done\. 5,000 USDC is in your wallet/);
    assert.deepEqual(a.sent(), ["approve", "supplyCollateral", "borrow"]);
    close(a.s.debt("USDC"), usd(5000));
    assert.ok(Math.abs(a.s.ltv("USDC") - 0.5) < 0.001);
  }));

test("a loan that lands under another hash is recognised, not repeated", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("other-hash"));
    await a.open();
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    assert.deepEqual(a.sent(), ["approve", "supplyCollateral", "borrow"]);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("while Base hasn't confirmed, the only thing on offer is to look again", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("lost"));
    await a.open();
    await a.start();
    await a.rest();
    assert.equal(await a.button(), "Look again");
    await a.start();
    await a.rest();
    assert.equal(a.sent().filter((n) => n === "borrow").length, 1, "it was sent a second time");
    a.s.late();
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("a wallet that errors after sending doesn't get a second loan", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("error-sent"));
    await a.open();
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    assert.equal(a.sent().filter((n) => n === "borrow").length, 1);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("an error from the wallet isn't proof that nothing was sent", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("error-unsent"));
    await a.sign();
    assert.match(await a.steps(), /may or may not have sent this/);
    assert.equal(await a.button(), "Look again");
    await a.wallet("ok");
    await a.start();
    await a.rest();
    assert.equal(a.sent("borrow").length, 1, "looking again sent another");
    a.s.late(); // it had been sent after all
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("and if it really wasn't sent, they can say so and carry on", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("error-unsent"));
    await a.sign();
    await a.click("#signing-close");
    assert.match(await a.banner(), /never said whether it did/);
    await a.click("#flight-drop");
    await a.until(`document.querySelector("#flight").hidden`);
    await a.wallet("ok");
    await a.ready();
    await a.sign();
    assert.match(await a.note(), /^Done/);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("no verdict is given while nothing can be read", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=35", null, async (a) => {
    await a.ready();
    // The connection drops as they confirm: the wallet errors and so does every read.
    a.s.onSend = (tx) => tx.data.startsWith("0x50d8cd4b") && (a.s.blockReads = true);
    await a.wallet(borrowing("error-sent"));
    await a.sign();
    assert.doesNotMatch(await a.steps(), /didn’t change/);
    assert.equal(await a.button(), "Look again");
    a.s.blockReads = false;
    await a.wallet("ok");
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    assert.equal(a.sent("borrow").length, 1);
  }));

test("closing the dialog doesn't lose a loan that's on its way", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("lost"));
    await a.sign();
    await a.click("#signing-close");
    assert.match(await a.banner(), /“Borrow 5000 USDC” is on its way/);
    await a.wallet("ok");
    await a.click("#borrow-go"); // they try again
    assert.equal(await a.ev(`document.querySelector("#signing").open`), false, "a second loan was offered");
    a.s.late();
    await a.look();
    assert.match(await a.text("#notice"), /“Borrow 5000 USDC” went through/);
    assert.equal(a.sent("borrow").length, 1);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("a loan that lands while the page is checking on it isn't called nothing", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("lost"));
    await a.sign(); // outlasts the minute after which "it did nothing" becomes a possible answer
    await a.click("#signing-close");
    await a.banner();
    // The position is read in one block, and the loan lands in the next, before
    // the page has asked how many transactions this account has sent.
    a.s.pick = (data) => {
      if (data.includes("a035b1fe")) return null; // it asks for prices, so it isn't the read that settles a step
      const before = clone(a.s);
      a.s.pick = null;
      a.s.late();
      return before;
    };
    await a.look();
    assert.match(await a.text("#notice"), /“Borrow 5000 USDC” went through/);
    assert.equal(a.sent("borrow").length, 1);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("neither does reloading the page", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("lost"));
    await a.open();
    await a.start();
    await a.until(`document.querySelectorAll('[data-state="done"]').length === 2 && document.querySelector('[data-state="sending"]')`);
    await a.cmd("Page.reload");
    await a.until(`window.prompts?.length === 0 && document.querySelector(".tick") && !document.querySelector("#signing").open`);
    await a.until(`/0x1111/.test(document.querySelector("#connect").textContent)`); // it reconnects by itself
    assert.match(await a.banner(), /is on its way/);
    await a.click("#borrow-go");
    assert.equal(await a.ev(`document.querySelector("#signing").open`), false);
    a.s.late();
    await a.look();
    assert.equal(a.sent("borrow").length, 1);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("nor does a second tab start another", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    const other = await chrome.page(a.url, { hash: "#borrow=5000&asset=USDC&ltv=40" });
    try {
      await other.until(`document.querySelector(".tick")`);
      await other.click("#connect");
      await other.until(`/^Borrow \\d/.test(document.querySelector("#borrow-go").textContent) && !document.querySelector("#borrow-go").disabled`);
      await a.wallet(borrowing("lost"));
      await a.sign();
      await other.until(`!document.querySelector("#flight").hidden`);
      await other.click("#borrow-go");
      assert.equal(await other.ev(`document.querySelector("#signing").open`), false);
      a.s.late();
      await a.start();
      await a.rest();
      assert.match(await a.note(), /^Done/);
      await other.until(`document.querySelector("#flight").hidden`);
      assert.equal(a.sent("borrow").length, 1);
    } finally {
      other.close();
    }
  }));

test("a step cancelled in the wallet is let go", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("lost"));
    await a.sign();
    a.s.replace();
    await a.start();
    await a.rest();
    assert.match(await a.steps(), /didn’t change anything in the pool/);
    await a.wallet("ok");
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    close(a.s.debt("USDC"), usd(5000));
  }));

test("taking collateral out twice takes two decisions", opts, () =>
  visit("#position", (s) => owing(s, usd(10_000), 50_000_000n), async (a) => {
    await a.until(`/You owe/.test(document.querySelector("#position-list").textContent)`);
    const take = async () => {
      await a.press("Take out cbBTC");
      await a.type(".change input", "0.11");
      await a.until(`!document.querySelector(".change .go").disabled`);
      await a.ev(`document.querySelector(".change .go").click()`);
    };
    await a.wallet("lost");
    await take();
    await a.until(`document.querySelector("#signing").open`);
    await a.start();
    await a.rest();
    await a.click("#signing-close");
    await a.banner();
    await a.wallet("ok");
    await take();
    a.s.late();
    await a.look();
    assert.equal(a.sent("withdrawCollateral").length, 1);
    assert.equal(a.s.position("USDC", ME).collateral, 39_000_000n);
  }));

test("a liquidation isn't reported as the customer's own repayment", opts, () =>
  visit("#position", (s) => {
    owing(s, usd(10_000), 24_000_000n);
    s.bal[USDC + ME] = s.allow[USDC + ME] = usd(20_000);
  }, async (a) => {
    await a.until(`/You owe/.test(document.querySelector("#position-list").textContent)`);
    a.s.onSend = () => { // a liquidator gets there first
      const pos = a.s.position("USDC", ME);
      a.s.markets.USDC.borrow -= a.s.debt("USDC");
      a.s.markets.USDC.borrowShares -= pos.borrowShares;
      Object.assign(pos, { borrowShares: 0n, collateral: 2_500_000n });
    };
    await a.wallet("reverts");
    await a.press("Repay");
    await a.press("All of it");
    await a.ev(`document.querySelector(".change .go").click()`);
    await a.until(`document.querySelector("#signing").open`);
    await a.start();
    await a.rest();
    assert.doesNotMatch(await a.note(), /loan is repaid/);
    assert.match(await a.steps(), /failed on Base|liquidated before your step/);
  }));

test("an endpoint a little behind doesn't stop a loan or raise an alarm", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    let old = null, times = 0;
    a.s.onSend = (tx) => tx.data.startsWith("0x238d6579") && (old = clone(a.s));
    // The safety check, which asks for the price and one position, is answered
    // twice by a machine that hasn't seen the collateral yet.
    a.s.pick = (data) => (old && times < 2 && data.includes("a035b1fe") && data.split("93c52062").length === 2 ? (times++, old) : null);
    await a.wallet("ok");
    await a.sign();
    assert.match(await a.note(), /^Done/, await a.steps());
    assert.equal(times, 2, "the late machine was never asked");
    close(a.s.debt("USDC"), usd(5000));
  }));

test("a receipt isn't judged by an older read", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=40", null, async (a) => {
    await a.ready();
    let old = null;
    a.s.onSend = (tx) => tx.data.startsWith("0x50d8cd4b") && (old = clone(a.s));
    a.s.pick = () => old;
    await a.wallet("ok");
    await a.open();
    await a.start();
    await a.until(`document.querySelector('[data-state="sending"]') && document.querySelectorAll('[data-state="done"]').length === 2`);
    await new Promise((r) => setTimeout(r, 400)); // 40 seconds of reads that are out of date
    assert.doesNotMatch(await a.steps(), /didn’t change/);
    old = null;
    await a.rest();
    assert.match(await a.note() + (await a.steps()), /Done/);
    assert.equal(a.sent("borrow").length, 1);
  }));

test("the account that signed is named when the wallet has moved on", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    await a.wallet("ok");
    await a.open();
    assert.match(await a.note(), /signed by 0x1111…1111/);
    await a.ev(`window.account = "0x2222222222222222222222222222222222222222"; window.mockProvider.emit("accountsChanged", [window.account])`);
    await a.start();
    await a.rest();
    assert.match(await a.note(), /It’s in 0x1111…1111, which isn’t the account your wallet has open now/);
    assert.equal(await a.text("#signing-close"), "Close");
  }));

test("a busy pool still makes ordinary loans, and says the rate is climbing", opts, () =>
  visit("#borrow=500&asset=USDC&ltv=50", (s) => {
    const m = s.markets.USDC;
    m.borrow = (m.supply * 905n) / 1000n;
    m.borrowShares = m.borrow * 1_000_000n;
  }, async (a) => {
    await a.ready();
    assert.match(await a.text("#borrow-cost"), /climbing every day until that changes/);
  }));

test("a smart wallet's failed inner call is never called done", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    await a.wallet(borrowing("inner-revert"));
    await a.open();
    await a.start();
    await a.rest();
    assert.match(await a.steps(), /didn’t change anything in the pool/);
    assert.doesNotMatch(await a.note(), /in your wallet/);
    assert.equal(a.s.debt("USDC"), 0n);
  }));

test("a forgotten wallet prompt can't start a second loan", opts, () =>
  visit("#borrow=4000&asset=USDC&ltv=60", (s) => owing(s, usd(5000), 20_000_000n), async (a) => {
    await a.ready();
    await a.open();
    await a.start();
    await a.until("window.prompts.length === 1"); // the wallet shows an approval
    await a.click("#signing-close"); // and they change their mind
    assert.match(await a.banner(), /still has a request open/);
    assert.equal(await a.ev(`document.querySelector("#flight-drop").hidden`), true, "it can't be waved away while it's open");
    await a.type("#borrow-amount", "3000");
    await a.click("#borrow-go");
    assert.equal(await a.ev(`document.querySelector("#signing").open`), false);
    await a.ev(`window.prompts[0].resolve("reject")`);
    await a.until(`document.querySelector("#flight").hidden`);
    await a.wallet("ok");
    await a.ready();
    await a.sign();
    assert.match(await a.note(), /^Done\. 3,000/);
    assert.deepEqual(a.sent(), ["approve", "supplyCollateral", "borrow"]);
    close(a.s.debt("USDC"), usd(8000));
    assert.ok(Math.abs(a.s.ltv("USDC") - 0.6) < 0.001, `opened at ${a.s.ltv("USDC")}`);
  }));

test("a forgotten prompt that's approved later is still followed", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=35", null, async (a) => {
    a.s.allow[BTC + ME] = 100_000_000n;
    await a.ready();
    await a.open();
    await a.start();
    await a.until("window.prompts.length === 1");
    await a.click("#signing-close");
    await a.banner();
    await a.ev(`window.prompts[0].resolve("ok")`);
    await a.look();
    assert.deepEqual(a.sent(), ["supplyCollateral"]);
    assert.match(await a.text("#notice"), /went through/);
  }));

test("loans that couldn't be read are never shown as none", opts, () =>
  visit("#position", (s) => (owing(s, usd(10_000), 26_000_000n), (s.blockReads = true)), async (a) => {
    await a.until(`/Couldn’t read this wallet’s loans/.test(document.querySelector("#position-list").textContent)`, 20_000);
    assert.doesNotMatch(await a.text("#position-list"), /Nothing borrowed/);
    await a.ev(`location.hash = "#borrow=2000&asset=USDC&ltv=75"`);
    await a.until(`document.querySelector("#borrow-go").textContent === "Reading your wallet"`);
    assert.equal(await a.ev(`document.querySelector("#borrow-go").disabled`), true);
    assert.match(await a.text("#borrow-danger"), /Checking whether this wallet already has a loan/);
  }));

test("a price that moves while the dialog is open stops the loan", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=75", null, async (a) => {
    await a.ready();
    await a.open();
    a.s.btc *= 0.9;
    await a.wallet("ok");
    await a.start();
    await a.rest();
    assert.match(await a.steps(), /BTC has moved\. This would now make the loan 83%/);
    assert.equal(a.s.debt("USDC"), 0n);
  }));

test("coming back to a background tab starts from today's price", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=75", null, async (a) => {
    await a.ready();
    await a.ev(`Object.defineProperty(document, "hidden", { get: () => window.away, configurable: true }); window.away = true`);
    a.s.btc *= 0.9;
    await a.ev(`window.away = false`);
    await a.wallet("ok");
    await a.open(); // before any timer or event has refreshed the page
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    assert.ok(a.s.ltv("USDC") <= 0.7501, `opened at ${a.s.ltv("USDC")}`);
  }));

test("adding to a loan describes both together", opts, () =>
  visit("#borrow=7000&asset=USDC&ltv=50", (s) => owing(s, usd(10_000), 50_000_000n), async (a) => {
    await a.ready();
    await a.until(`/already owe/.test(document.querySelector("#borrow-danger").textContent)`);
    assert.match(await a.text("#borrow-ltv-text"), /With what you already owe, the loan is 50%/);
    await a.type("#borrow-collateral", "0");
    await a.until(`/is 70%/.test(document.querySelector("#borrow-ltv-text").textContent)`);
  }));

test("a small pool can't be emptied into a runaway rate", opts, () =>
  visit("#borrow=0.95&asset=BTC&ltv=40", (s) => {
    Object.assign(s.markets.BTC, { supply: 100_000_000n, supplyShares: 100_000_000n * 1_000_000n });
    s.bal[USDC + ME] = usd(1_000_000);
  }, async (a) => {
    await a.until(`/Only 0\\.9 BTC can be borrowed at once/.test(document.querySelector("#borrow-problem").textContent)`);
    assert.equal(await a.ev(`document.querySelector("#borrow-go").disabled`), true);
    await a.type("#borrow-amount", "0.1");
    await a.ready();
  }));

const THEM = "0x2222222222222222222222222222222222222222";
const positionText = (a, pattern) => a.until(`${pattern}.test(document.querySelector("#position-list").innerText) && document.querySelector("#position-list").innerText`);

test("any address can be looked up without a wallet, and only read", opts, () =>
  visit("#position", (s) => owing(s, usd(10_000), 30_000_000n, THEM), async (a) => {
    await positionText(a, /See what you owe/);
    await a.type("#look-address", "0x2222");
    await a.ev(`document.querySelector("#look").requestSubmit()`);
    assert.match(await a.text("#look-problem"), /There isn’t a full address in that/);
    await a.type("#look-address", THEM);
    await a.ev(`document.querySelector("#look").requestSubmit()`);
    const text = await positionText(a, /Owes/);
    assert.match(text, /0x2222…2222[^]*Owes 10,000(\.\d\d)? USDC against 0\.3 cbBTC[^]*The loan is 69% of its collateral\. It’s liquidated if BTC falls 20%/);
    assert.equal(await a.ev("location.hash"), "#position=" + THEM, "the link can't be shared");
    assert.equal(await a.ev(`[...document.querySelectorAll("#position-list button")].map((b) => b.textContent).join()`), "connect that wallet");
    assert.equal(await a.text("#look-problem"), "");
  }, { wallet: false }));

test("looking somebody up doesn't touch what the wallet signs", opts, () =>
  visit("#position=" + THEM, (s) => owing(s, usd(10_000), 30_000_000n, THEM), async (a) => {
    assert.match(await positionText(a, /Owes/), /connected to 0x1111…1111, not this address/);
    assert.equal(await a.ev(`document.querySelectorAll("#position-list button").length`), 0, "someone else's loan has buttons");
    await a.ev(`location.hash = "#borrow=5000&asset=USDC&ltv=50"`);
    await a.ready();
    assert.match(await a.text("#borrow-ltv-text"), /^Your loan is 50%/, "their debt was counted as ours");
    await a.wallet("ok");
    await a.open();
    await a.start();
    await a.rest();
    close(a.s.debt("USDC"), usd(5000));
    assert.equal(a.s.debt("USDC", THEM), usd(10_000));
    await a.ev(`location.hash = "#position"`);
    assert.match(await positionText(a, /You owe/), /You owe 5,000(\.\d\d)? USDC/);
  }));

test("the wallet's own address gets the full view, however it was reached", opts, () =>
  visit("#position=" + ME, (s) => owing(s, usd(10_000), 30_000_000n), async (a) => {
    assert.match(await positionText(a, /You owe/), /You’re liquidated if BTC falls/);
    assert.ok(await a.ev(`[...document.querySelectorAll("#position-list button")].some((b) => b.textContent === "Repay")`));
  }));

test("a loan past its limit says so", opts, () =>
  visit("#position=" + THEM, (s) => owing(s, usd(10_000), 23_000_000n, THEM), async (a) => {
    assert.match(await positionText(a, /Owes/), /it can be liquidated right now/);
  }, { wallet: false }));

test("someone new to Base is told what's missing", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", (s) => ((s.eth = 0n), (s.bal[BTC + ME] = 0n)), async (a) => {
    const help = await a.until(`document.querySelector("#borrow-help:not([hidden])")?.innerText`);
    assert.match(help, /Ordinary Bitcoin doesn’t count until it’s turned into cbBTC on Base\. How to do that\. This wallet has no ETH on Base/);
    await a.ev(`location.hash = "#lend=50&asset=USDC"`);
    assert.match(await a.until(`document.querySelector("#lend-help:not([hidden])")?.innerText`), /USDC on Ethereum or another network doesn’t show here/);
  }));

test("amounts can be typed the way people in Portugal write them", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    await a.type("#borrow-amount", "2.500,50");
    await a.type("#borrow-collateral", "0,3");
    await a.until(`/^Borrow 2,500\\.50 USDC$/.test(document.querySelector("#borrow-go").textContent)`);
    assert.match(await a.text("#borrow-ltv-text"), /^Your loan is 17%/);
    await a.wallet("ok");
    await a.open();
    await a.start();
    await a.rest();
    assert.equal(a.s.position("USDC", ME).collateral, 30_000_000n);
    close(a.s.debt("USDC"), 2_500_500_000n);
  }));

test("a loan that couldn't be opened isn't described as if it could", opts, () =>
  visit("#borrow=5000&asset=USDC&with=0.05", null, async (a) => {
    await a.until(`/The most is 75%/.test(document.querySelector("#borrow-problem").textContent)`);
    await a.until(`document.querySelector("#borrow-danger").textContent === ""`); // once the wallet has been read
    assert.match(await a.text("#borrow-ltv-text"), /more than your BTC is worth/);
    assert.equal(await a.text("#borrow-odds"), "");
    for (const nonsense of ["abc", "1.2.3", ""]) await a.type("#borrow-amount", nonsense); // used to break the gauge
    await a.type("#borrow-amount", "1000");
    await a.until(`/falls/.test(document.querySelector("#borrow-danger").textContent)`);
  }));

test("before anyone signs, it says how loans this size have fared", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    assert.match(await a.text("#borrow-odds"), /would have been liquidated within 90 days 11% of the time, and within a year 33% of the time/);
    await a.type("#borrow-ltv", "25");
    assert.match(await a.text("#borrow-odds"), /within a year 2% of the time, and never within 90 days/);
    await a.type("#borrow-ltv", "75");
    await a.ready();
    await a.open();
    assert.match(await a.text("#signing-terms"), /^You pay \d\.\d\d% a year, and that varies\. Your loan can be closed if BTC falls 1[23]%, to \$42,\d{3}/);
  }));

test("what's typed survives a reload, and an old link still opens as it did", opts, () =>
  visit("#lend=50&asset=USDC", null, async (a) => {
    await a.ev(`location.hash = "#borrow=5000&asset=USDC&ltv=50"`);
    await a.ready();
    await a.type("#borrow-amount", "1234,5");
    await a.type("#borrow-collateral", "0,2");
    await a.until(`location.hash.includes("with=")`);
    await a.cmd("Page.reload");
    await a.until(`document.querySelector("#borrow-collateral")?.value === "0,2" && document.querySelector("#borrow-amount").value === "1234,5"`);
    await a.ev(`location.hash = "#borrow=5000&asset=USDC"`);
    await a.until(`/^Your loan is \\d\\d%/.test(document.querySelector("#borrow-ltv-text").textContent) && document.querySelector("#borrow-problem").textContent === ""`);
  }));

test("euros are offered when they cost clearly less, and only then", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", (s) => (s.markets.EURC.borrow = s.markets.EURC.supply / 10n), async (a) => {
    await a.until(`/Borrowing euros costs .*Borrow euros instead/.test(document.querySelector("#borrow-other:not([hidden])")?.innerText)`);
    await a.click("#borrow-other button");
    await a.until(`document.querySelector("#borrow-asset").value === "EURC"`);
    assert.equal(await a.ev(`document.querySelector("#borrow-other").hidden`), true);
  }));

test("a change to a loan is described before it's signed, and says how much is enough", opts, () =>
  visit("#position", (s) => (owing(s, usd(10_000), 30_000_000n), (s.bal[USDC + ME] = usd(20_000))), async (a) => {
    await positionText(a, /You owe/);
    await a.press("Add cbBTC");
    await a.press("Enough for 50%");
    const about = `document.querySelector(".change .fact").innerText`;
    assert.match(await a.until(about), /^That leaves the loan at 50% of its collateral, liquidated if BTC falls 4[12]%/);
    await a.press("Repay");
    await a.press("Enough for 50%");
    assert.match(await a.until(about), /^That leaves the loan at 50%/);
    await a.press("All of it");
    assert.equal(await a.until(about), "That pays off the loan.");
  }));

test("with no wallet, there's a way forward on a computer and on a phone", opts, async () => {
  const s = world();
  const server = await serve(s);
  try {
    for (const [phone, title, links] of [[false, "You need a wallet to sign with", ["rabby.io", "metamask.io", "www.coinbase.com"]], [true, "Open this page in your wallet app", ["link.metamask.io", "phantom.com", "go.cb-w.com"]]]) {
      const pg = await chrome.page(`http://127.0.0.1:${server.address().port}/`, { hash: "#borrow=5000&asset=USDC", wallet: false, phone });
      await pg.until(`document.querySelector(".tick")`);
      await pg.click("#borrow-go");
      await pg.until(`document.querySelector("#wallets").open`);
      assert.equal(await pg.text("#wallets-title"), title);
      assert.deepEqual(await pg.ev(`[...document.querySelectorAll("#wallets-list a.quiet")].map((x) => x.host)`), links);
      assert.equal(await pg.text("#wallets-close"), "Close");
      pg.close();
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("nobody past their limit is told that too little is enough", opts, () =>
  visit("#position", (s) => (owing(s, usd(10_000), 23_000_000n), (s.bal[USDC + ME] = usd(20_000))), async (a) => {
    assert.match(await positionText(a, /You owe/), /it can be liquidated right now\. Repaying enough, or adding enough collateral, stops that/);
    const about = `document.querySelector(".change .fact").innerText`;
    await a.press("Repay");
    await a.type(".change input", "100");
    assert.match(await a.until(about), /^That isn’t enough\. The loan could still be liquidated right now/);
    await a.press("Add cbBTC");
    await a.type(".change input", "0.001");
    assert.match(await a.until(about), /^That isn’t enough/);
    await a.press("Enough for 50%");
    assert.match(await a.until(about), /^That leaves the loan at 50%/);
  }));

test("someone in danger with an empty wallet is told where to get more", opts, () =>
  visit("#position", (s) => (owing(s, usd(10_000), 26_000_000n), (s.bal[BTC + ME] = 0n)), async (a) => {
    await positionText(a, /You owe/);
    await a.press("Repay");
    await a.type(".change input", "500");
    assert.match(await a.until(`document.querySelector(".change .problem").innerText`), /no USDC on Base, and this needs 500 USDC\. A smaller amount helps too\. Swap something else in this wallet for USDC, or send USDC on Base from Coinbase or Kraken/);
  }));

test("repaying the amount on the page closes the loan, though it has grown since", opts, () =>
  visit("#position", (s) => (owing(s, 5_000_123_900n, 30_000_000n), (s.bal[USDC + ME] = usd(20_000))), async (a) => {
    assert.match(await positionText(a, /You owe/), /You owe 5,000\.12 USDC/);
    await a.wallet("ok");
    await a.press("Repay");
    await a.type(".change input", "5000.12");
    assert.equal(await a.until(`document.querySelector(".change .fact").innerText`), "That pays off the loan.");
    await a.click(".change .go");
    await a.until(`document.querySelector("#signing").open`);
    assert.equal(await a.text("#signing-title"), "Repay the whole loan");
    await a.start();
    await a.rest();
    assert.equal(a.s.position("USDC", ME).borrowShares, 0n);
  }));

test("Bitcoin already put in isn't asked for again", opts, () =>
  visit("#borrow=5000&asset=USDC&with=0.3", (s) => ((s.position("USDC", ME).collateral = 30_000_000n), (s.bal[BTC + ME] = 0n)), async (a) => {
    await a.ready();
    assert.match(await a.text("#borrow-ltv-text"), /^Your loan is 34%/);
    assert.match(await a.text("#borrow-danger"), /That counts the 0\.3 cbBTC you’ve already put in/);
    await a.wallet("ok");
    await a.open();
    await a.start();
    await a.rest();
    assert.deepEqual(a.sent(), ["borrow"]);
    assert.equal(a.s.position("USDC", ME).collateral, 30_000_000n);
  }));

test("a market that moves while the window is open doesn't get the old terms signed", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    await a.ready();
    await a.open();
    a.s.btc *= 0.93; // well inside the limit, and still not what the window says
    await a.wallet("ok");
    await a.start();
    await a.rest();
    assert.match(await a.steps(), /The market has moved since this window opened\. The loan would now be 54%/);
    assert.equal(a.s.debt("USDC"), 0n);
  }));

/** What the page's own timer does, without the wait. Tabs opened side by side count as hidden, so this one says it's in front. */
const readAgain = (a) => a.ev(`Object.defineProperty(document, "hidden", { get: () => false, configurable: true }); document.dispatchEvent(new Event("visibilitychange"))`);

test("a refresh changes only what has changed", opts, () =>
  visit("#borrow=0.1&asset=BTC", null, async (a) => {
    await a.until(`/Nobody is lending BTC here yet/.test(document.querySelector("#borrow-problem").textContent)`);
    await a.ev(`document.querySelector("#borrow-means a").focus()`);
    await a.ev(`window.said = 0; for (const el of document.querySelectorAll("[role=alert], [role=status]")) new MutationObserver(() => window.said++).observe(el, { childList: true, subtree: true, characterData: true })`);
    const asked = `performance.getEntriesByType("resource").filter((e) => e.name.endsWith("/rpc")).length`;
    for (let i = 0; i < 3; i++) {
      const before = await a.ev(asked);
      await readAgain(a);
      await a.until(`${asked} >= ${before + 2}`);
    }
    await a.ev("new Promise((r) => setTimeout(r, 10_000))"); // sped up by the harness. Time for the last answer to be drawn.
    assert.equal(await a.ev(`document.activeElement.textContent`), "What that means, and how to get it");
    assert.equal(await a.ev("window.said"), 0, "a screen reader would read it all out again");
  }));

test("a problem beside an open box is said once, not at every refresh", opts, () =>
  visit("#position", (s) => owing(s, usd(10_000), 30_000_000n), async (a) => {
    await positionText(a, /You owe/);
    await a.press("Repay");
    await a.type(".change input", "500");
    await a.ev(`document.querySelector(".change input").focus()`);
    await a.until(`/no USDC on Base/.test(document.querySelector(".change .problem").textContent)`);
    await a.ev(`window.said = 0; new MutationObserver(() => window.said++).observe(document.querySelector(".change .problem"), { childList: true, subtree: true, characterData: true })`);
    const asked = `performance.getEntriesByType("resource").filter((e) => e.name.endsWith("/rpc")).length`;
    for (let i = 0; i < 2; i++) {
      const before = await a.ev(asked);
      await readAgain(a);
      await a.until(`${asked} >= ${before + 2}`);
    }
    await a.ev("new Promise((r) => setTimeout(r, 10_000))");
    assert.equal(await a.ev("window.said"), 0);
  }));

test("every look-up is answered aloud, even the same one again, and then forgotten", opts, () =>
  visit("#position", (s) => owing(s, usd(10_000), 30_000_000n, THEM), async (a) => {
    await positionText(a, /See what you owe/);
    const said = `document.querySelector("#look-said").textContent`;
    const search = () => a.ev(`document.querySelector("#look").requestSubmit()`);
    await a.type("#look-address", THEM);
    await search();
    assert.equal(await a.until(said), "Found 0x2222…2222. What it has is shown above.");
    await a.ev(`window.said = 0; new MutationObserver(() => window.said++).observe(document.querySelector("#look-said"), { childList: true, subtree: true, characterData: true })`);
    await search();
    await a.until(`window.said > 0 && ${said}`);
    await a.ev(`location.hash = "#position"`);
    await a.until(`${said} === ""`);
  }, { wallet: false }));

test("when a step fails, the keyboard goes back to the button, unless they've moved on", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", null, async (a) => {
    const at = () => a.ev("document.activeElement.id");
    const declined = async (moved) => {
      await a.ev(`document.querySelector("#signing-start").focus()`);
      await a.start();
      await a.until("window.prompts.length === 1");
      if (moved) await a.ev(`document.querySelector("#signing-close").focus()`);
      await a.ev(`window.prompts.pop().resolve("reject")`);
      await a.rest();
      assert.match(await a.steps(), /You declined this/);
    };
    await a.ready();
    await a.open();
    await declined(false);
    assert.equal(await at(), "signing-start");
    await declined(true);
    assert.equal(await at(), "signing-close", "Try again was put under their Enter key");
  }));

test("the words around an open box keep up with the price", opts, () =>
  visit("#position", (s) => (owing(s, usd(10_000), 30_000_000n), (s.bal[USDC + ME] = usd(20_000))), async (a) => {
    await positionText(a, /You owe/);
    await a.press("Repay");
    await a.type(".change input", "12");
    await a.ev(`document.querySelector(".change input").focus()`);
    a.s.btc = 38_000;
    await readAgain(a);
    await a.until(`/can be liquidated right now/.test(document.querySelector("#position-list").innerText)`);
    assert.equal(await a.ev(`document.activeElement.value`), "12", "the box was taken away from under them");
  }));

test("the app works without the file of past prices", opts, () =>
  visit("#borrow=5000&asset=USDC&ltv=50", (s) => (s.missing = "/history.json"), async (a) => {
    await a.ready();
    assert.equal(await a.text("#borrow-odds"), "");
    assert.match(await a.text("#borrow-danger"), /falls 42%/);
  }));

test("the pages to read work without a wallet, with live numbers", opts, async () => {
  const s = world();
  const server = await serve(s);
  const at = `http://127.0.0.1:${server.address().port}/`;
  try {
    await Promise.all(["how", "risks", "check", "about"].map(async (name) => {
      const pg = await chrome.page(at + name, {});
      await pg.until(`document.querySelector(".mark-now:not([hidden]) b")?.textContent === "$48,600"`);
      assert.equal(await pg.ev(`document.querySelectorAll("h1").length`), 1, name);
      assert.equal(await pg.ev(`document.documentElement.scrollWidth > innerWidth`), false, name + " scrolls sideways");
      if (name === "how") {
        assert.match(await pg.ev(`document.querySelector("[data-live]").innerText.trim()`), /^Right now euros cost \d+\.\d\d% a year and dollars \d+\.\d\d%\.$/);
        await pg.type("#fall", "45");
        assert.match(await pg.text("#fall-result"), /^Your loan can be closed\. Below \$28,2/);
        assert.deepEqual(await pg.ev(`[...document.querySelectorAll("#past-rows tr")].map((r) => [...r.cells].map((c) => c.textContent))`), [["25%", "Never", "2%"], ["40%", "4%", "17%"], ["50%", "11%", "33%"], ["60%", "20%", "40%"], ["75%", "56%", "68%"]]);
      }
      assert.deepEqual(pg.logs, [], name);
      assert.deepEqual(await pg.ev("window.violations"), [], name + " is blocked by the content policy");
      pg.close();
    }));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a loan can be checked from anything with its address in it", opts, async () => {
  const s = world();
  owing(s, usd(10_000), 30_000_000n, THEM);
  const server = await serve(s);
  const pg = await chrome.page(`http://127.0.0.1:${server.address().port}/check`, { wallet: false });
  try {
    await pg.until(`document.querySelector(".mark-now:not([hidden])")`);
    await pg.type("#look-address", "0x" + "ab".repeat(32)); // a transaction, not an address
    await pg.ev(`document.querySelector("#look").requestSubmit()`);
    assert.match(await pg.text("#look-problem"), /There isn’t a full address in that/);
    await pg.type("#look-address", `https://basescan.org/address/${THEM}#tokentxns`);
    await pg.ev(`document.querySelector("#look").requestSubmit()`);
    await pg.until(`/Owes 10,000(\\.\\d\\d)? USDC/.test(document.querySelector("#position-list")?.innerText)`);
    assert.equal(await pg.ev("location.hash"), "#position=" + THEM);
  } finally {
    pg.close();
    server.closeAllConnections();
    server.close();
  }
});

test("lending works the same way", opts, () =>
  visit("#lend=1000&asset=USDC", (s) => (s.bal[USDC + ME] = usd(1000)), async (a) => {
    await a.ready();
    await a.wallet("ok");
    await a.open();
    await a.start();
    await a.rest();
    assert.match(await a.note(), /^Done/);
    assert.deepEqual(a.sent(), ["approve", "lend"]);
  }));
});

// Needs no browser.
test("every link between the pages leads somewhere", () => {
  const dir = new URL("./webapp/", import.meta.url);
  const pages = Object.fromEntries(readdirSync(dir).filter((f) => f.endsWith(".html")).map((f) => [f.replace(".html", ""), readFileSync(new URL(f, dir), "utf8")]));
  const links = Object.entries(pages).flatMap(([name, html]) => [...html.matchAll(/href="([^"]+)"/g)].map(([, href]) => [name, href]));
  // The app writes some of its links itself.
  for (const [, href] of readFileSync(new URL("app.js", dir), "utf8").matchAll(/"((?:how|risks|check|about)#[a-z]+)"/g)) links.push(["app.js", href]);
  assert.ok(links.length > 60);
  for (const [name, href] of links) {
    if (/^(https:|style\.css|icon\.svg|fonts\/)/.test(href)) continue;
    const [page, id] = href.replace("./", "").split("#");
    const target = page === "" ? (href.startsWith("#") ? name.replace("app.js", "index") : "index") : page === "position" ? "index" : page; // /position is the app too
    assert.ok(pages[target], `${name} links to ${href}, and there's no such page`);
    if (id && target !== "index") assert.ok(pages[target].includes(`id="${id}"`), `${name} links to ${href}, and that page has no #${id}`);
    if (id && target === "index") assert.match(id, /^(borrow|lend|position)/, `${name} links to ${href}`);
  }
  for (const [name, html] of Object.entries(pages)) {
    assert.ok(html.includes(`<link rel="canonical" href="https://interest.fred.cash/${name === "index" ? "" : name}">`), name);
    assert.doesNotMatch(html, /TODO|<script(?! type="module" src=)|\sstyle="|\son[a-z]+="/, name + " has something unfinished, or that the content policy blocks");
  }
});
