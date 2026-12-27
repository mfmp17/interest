// Words, numbers and the tide gauge, shared by every page.

export const number = (v, places = 0) => new Intl.NumberFormat("en-US", { maximumFractionDigits: places }).format(v);
export const short = (v) => new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v);
export const percent = (v, places = 2) => (v * 100).toFixed(places) + "%";

export function element(tag, props = {}, ...children) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...children);
  return el;
}

/** Puts parts in el, unless they'd read the same. A rewrite makes screen readers say it again, and takes the keyboard off a link. */
export function put(el, ...parts) {
  const next = element("div", {}, ...parts);
  if (next.innerHTML !== el.innerHTML) el.replaceChildren(...next.childNodes);
}

/** Fills el with text, setting **bold** parts in <b>. Never parses HTML. */
export const say = (el, text) => put(el, ...text.split("**").map((part, i) => (i % 2 ? element("b", { textContent: part }) : part)));

/** Asks again if a file doesn't arrive, because without it the page is dead. */
export async function json(file) {
  for (let left = 3; ; left--) {
    try {
      return await (await fetch(file)).json();
    } catch (error) {
      if (left === 0) throw error;
      await new Promise((done) => setTimeout(done, 1000));
    }
  }
}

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

/** now: a price, or null, and what to call it. level: where the water stands. above: it comes down from the top. */
export function drawGauge({ max, now, nowText, nowLabel = "BTC now", level, levelText, above = false, calm = false, unit }) {
  const height = gauge.scale.clientHeight;
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) / 16; // labels grow with the reader's text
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
  mark(gauge["mark-now"], now, nowText, nowLabel);
  mark(gauge["mark-level"], level, ...(wet ? levelText : ["", ""]));
  // The line's label sits in the water, and on the dry side once the price has gone under.
  const past = wet && now !== null && (above ? now > level : now < level);
  const onTop = above !== past;
  gauge["mark-level"].classList.toggle("above", onTop);
  gauge["mark-level"].classList.toggle("calm", calm);
  // Close to the line the two labels would collide, so the price's steps away from it.
  const close = wet && now !== null && Math.abs(px(now) - px(level)) < 34 * rem;
  gauge["mark-now"].classList.toggle("lifted", close && !onTop);
  gauge["mark-now"].classList.toggle("sunk", close && onTop);

  const taken = [];
  if (now !== null) taken.push([px(now) - 34 * rem, px(now) + 34 * rem]);
  if (wet) taken.push(onTop ? [px(level) - 64 * rem, px(level)] : [px(level), px(level) + 64 * rem]);
  const { step, minor } = ticks(max);
  const marks = [];
  for (let i = 0; i * minor <= max * 1.0001; i++) {
    const v = i * minor;
    const major = i % 5 === 0;
    const tick = element("div", { className: major ? "tick major" : "tick" });
    tick.style.top = at(v) + "%";
    const clear = taken.every(([a, b]) => px(v) < a - 8 * rem || px(v) > b + 8 * rem);
    if (major && v > 0 && clear && px(v) > 6) tick.append(element("span", { textContent: unit(v, step) }));
    marks.push(tick);
  }
  gauge.scale.replaceChildren(...marks);
}
