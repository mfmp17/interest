// The pages people read: today's numbers in the gauge and in the text, an example
// loan to try a fall in BTC on, and the address box. Nothing here meets a wallet.

import * as p from "./pool.js";
import { reader } from "./base.js";
import { drawGauge, element, json, number, percent, say } from "./gauge.js";

const $ = (id) => document.getElementById(id);
const [cfg, past] = await Promise.all([json("markets.json").then(p.loadConfig), json("history.json").catch(() => null)]);
const market = cfg.markets.find((m) => m.key === "USDC");
const dollars = (v) => "$" + number(v);
const thousands = (v) => "$" + number(v / 1000) + "k";

// ---- the example loan ------------------------------------------------------------

const LOAN = 5000;
const START = p.DEFAULT_LTV / 100;
let btc = null; // until Base answers
let trying = false; // the example is on screen, so the gauge belongs to it

const drawPrice = () => btc && drawGauge({ max: btc * 1.3, now: btc, nowText: dollars(btc), level: null, unit: thousands });

function draw() {
  if ($("try")) drawExample(btc ?? 50_000, btc !== null);
  else drawPrice();
}

function drawExample(btc, live) {
  const fall = Number($("fall").value) / 100;
  const price = btc * (1 - fall);
  const line = p.liquidationPrice(market, START, btc);
  const size = START / (1 - fall);

  say($("example"), `Say ${live ? "" : `BTC is at ${dollars(btc)} and `}you borrow **${number(LOAN)} dollars** against **${number(LOAN / START / btc, 3)} BTC**, so the loan starts at half of what your Bitcoin is worth.`);
  $("fall-text").textContent = fall === 0 ? "BTC stays where it is" : `BTC falls ${percent(fall, 0)}, to ${dollars(price)}`;
  say(
    $("fall-result"),
    price <= line
      ? `**Your loan can be closed.** Below ${dollars(line)} anyone can repay it and take Bitcoin worth the debt plus ${percent(p.penalty(market), 1)}. You keep the dollars you borrowed, and whatever Bitcoin is left.`
      : `The loan is **${percent(size, 0)}** of what your Bitcoin is worth. ${size < 0.65 ? "Nothing happens yet. Repaying some or adding Bitcoin leaves more room." : "It’s still yours, but it’s time to repay some or add Bitcoin."}`,
  );
  if (!trying) return drawPrice();
  drawGauge({
    max: btc * 1.3,
    now: price,
    nowText: dollars(price),
    nowLabel: fall > 0 ? "BTC after that" : live ? "BTC now" : "example price",
    level: line,
    levelText: [dollars(line), "liquidation"],
    unit: thousands,
  });
}

if ($("try")) {
  $("fall").oninput = draw;
  $("try").hidden = false;
  new IntersectionObserver(([seen]) => ((trying = seen.isIntersecting), draw()), { rootMargin: "-15% 0px" }).observe($("try"));
  draw();
}
addEventListener("resize", draw);

// ---- how loans of each size have fared -------------------------------------------

if (past && $("past")) {
  const often = (v) => (v === 0 ? "Never" : v < 0.01 ? "Under 1%" : percent(v, 0));
  for (const size of [25, 40, 50, 60, 75]) {
    const [, quarter, year] = past.BTC[size];
    $("past-rows").append(element("tr", {}, element("th", { scope: "row", textContent: size + "%" }), element("td", { textContent: often(quarter) }), element("td", { textContent: often(year) })));
  }
  $("past-to").textContent = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(past.to));
  $("past").hidden = false;
  // Showing this pushed the rest of the page down. Older Safari doesn't follow, so it goes back to where the link pointed.
  if (location.hash && !CSS.supports("overflow-anchor", "auto")) $(location.hash.slice(1))?.scrollIntoView();
}

// ---- the address box ---------------------------------------------------------------

if ($("look")) {
  $("look").onsubmit = (event) => {
    event.preventDefault();
    const address = p.findAddress($("look-address").value);
    $("look-problem").textContent = address ? "" : "There isn’t a full address in that. It starts with 0x and has 40 more letters and numbers.";
    if (address) location.href = "./#position=" + address;
  };
}

// ---- today's numbers ------------------------------------------------------------------

const base = reader(cfg);

async function today() {
  try {
    const { books } = await base.books();
    btc = books.USDC.btc;
    draw();
    for (const el of document.querySelectorAll("[data-rate]")) {
      const [side, key] = el.dataset.rate.split(" ");
      el.textContent = percent(books[key][side === "borrow" ? "borrowApy" : "lendApy"]);
    }
    for (const el of document.querySelectorAll("[data-live]")) el.hidden = false;
  } catch {} // every page reads fine without them
}

await today();
setInterval(() => document.hidden || today(), 60_000);
document.addEventListener("visibilitychange", () => document.hidden || today()); // "now" has to mean now
