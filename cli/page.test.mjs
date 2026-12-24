// Drives the real page in headless Chrome against a simulated Base and a wallet
// that misbehaves on request. Needs Chrome: `node --test page.test.mjs`.
import { describe as suite, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ME, browser, cfg, chromePath, clone, describe, serve, world } from "./testdata/browser.mjs";

const opts = { skip: chromePath ? false : "Chrome isn't installed (set CHROME to its path)", timeout: 40_000 };
const BTC = cfg.tokens.BTC.address.toLowerCase(), USDC = cfg.tokens.USDC.address.toLowerCase();
let chrome;

/** Opens the page on a fresh world, connects the wallet, and hands both to the test. */
async function visit(hash, set, run) {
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
    await app.connect();
    await run(app);
    assert.deepEqual(pg.logs, []);
    assert.deepEqual(await pg.ev("window.violations"), [], "blocked by the content policy");
  } finally {
    pg.close();
    server.closeAllConnections();
    server.close();
  }
}

/** Gives the wallet a loan it already had before this page was opened. */
const owing = (s, debt, collateral) => {
  const pos = s.position("USDC", ME);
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
