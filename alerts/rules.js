// What to tell someone about their loans, and when. There's no network and no
// storage in here, so every rule can be read in one place and tested by itself.
//
// A watch is { chat, address, within, levels, pools, told, lost }:
//   within  how close to liquidation, in percent, before the first warning
//   levels  for each pool, the closest line they've been warned about. Nothing if they're clear.
//   pools   what the address held at the last look: { USDC: [debt, collateral], … }
//   told    when they last heard from us, in seconds
//   lost    since when nothing could be read, or null

import * as p from "../cli/webapp/pool.js";

export const CHOICES = [10, 15, 25];
export const DEFAULT_WITHIN = 15;
const CLOSER = [15, 10, 5, 2, 0]; // once more at each of these. 0 means it can be liquidated already.
const CLEAR = 3; // points past the line before it counts as safe, so a price sitting on it doesn't nag
const REARM = 1.5; // points back up before the same line can warn again
const NAG = 2 * 3600; // within 5%, say so again this often
const BLIND = 10 * 60; // nothing readable for this long means they aren't being watched
const HELLO = 7 * 86_400; // a sign of life, so silence means something

const number = (v, places = 0) => new Intl.NumberFormat("en-US", { maximumFractionDigits: places }).format(v);
const amount = (units, t) => {
  const v = p.toNumber(units, t.decimals);
  const cents = t.decimals !== 8 && Math.round(v * 100) % 100 !== 0;
  return `${new Intl.NumberFormat("en-US", { maximumFractionDigits: t.decimals === 8 ? 8 : 2, minimumFractionDigits: cents ? 2 : 0 }).format(v)} ${t.name}`;
};
const price = (m, v) => (m.key === "EURC" ? "€" : "$") + number(v);
export const shortened = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Rounded down, so nobody is told they have more room than they do. */
const points = (room) => (room < 10 ? Math.floor(room * 10) / 10 : Math.floor(room));

/** An address's loans, nearest to liquidation first. `room` is how far BTC has to move, in percent. */
export function loans(cfg, books, positions) {
  return cfg.markets
    .filter((m) => books[m.key]) // a pool that couldn't be read is dealt with in look()
    .map((m) => {
      const b = books[m.key], h = p.holdings(m, positions[m.key], b);
      return { m, b, h, room: h.health > 1 ? Math.abs(h.liquidation / b.btc - 1) * 100 : 0 };
    })
    .filter((l) => l.h.debt > 0n)
    .sort((x, y) => x.room - y.room);
}

/** Pools they owe in whose price couldn't be read. Not the same as owing nothing. */
export const unread = (cfg, books, positions) => cfg.markets.filter((m) => !books[m.key] && positions[m.key].borrowShares > 0n);

const falls = (m) => (m.collateral === "BTC" ? "falls" : "rises");
const what = (m) => (m.collateral === "BTC" ? "BTC is" : "dollars are");
const penalty = (m) => (p.penalty(m) * 100).toFixed(1) + "%";

export const standing = ({ m, b, h, room }) =>
  room > 0
    ? `${amount(h.debt, m.loanToken)} against ${amount(h.collateral, m.collateralToken)}. BTC is ${price(m, b.btc)}, and it’s liquidated if that ${falls(m)} ${points(room)}%, to ${price(m, h.liquidation)}.`
    : `${amount(h.debt, m.loanToken)} against ${amount(h.collateral, m.collateralToken)}. BTC is ${price(m, b.btc)}, and it can be liquidated right now.`;

const link = (site, address) => `${site}/#position=${address}`;

/** Rounded up to a length people can type, so it's never quite too little. */
function enough(units, t) {
  const step = 10n ** BigInt(t.decimals === 8 ? 4 : t.decimals);
  return amount(((units + step - 1n) / step) * step, t);
}

function danger(l, watch, site) {
  const { m, b, h, room } = l;
  const { add, repay } = p.backTo(h, p.DEFAULT_LTV, b.price);
  const fix = `To bring it back to ${p.DEFAULT_LTV}%, repay ${enough(repay, m.loanToken)} or add ${enough(add, m.collateralToken)}. Any less helps too:\n${link(site, watch.address)}`;
  return room > 0
    ? `${shortened(watch.address)} is ${points(room)}% from liquidation.\n\nBTC is ${price(m, b.btc)}. If it ${falls(m)} to ${price(m, h.liquidation)}, your ${what(m)} sold to repay the loan, and you lose a further ${penalty(m)}.\n\nYou owe ${amount(h.debt, m.loanToken)} against ${amount(h.collateral, m.collateralToken)}. ${fix}`
    : `${shortened(watch.address)} can be liquidated right now.\n\nBTC is ${price(m, b.btc)}, and your limit was ${price(m, h.liquidation)}. Anyone can close this loan at any moment, and you’d lose a further ${penalty(m)}. If it’s still open, you can stop that.\n\n${fix}`;
}

/** The deepest line the loan has crossed, or null. */
const crossed = (room, within) => [within, ...CLOSER.filter((n) => n < within)].filter((n) => room <= n).at(-1) ?? null;

/**
 * One look at one address. Gives back what to say, if anything, and the watch as
 * it should be saved once that has been delivered.
 */
export function look(cfg, watch, books, positions, now, site) {
  const say = [];
  const open = loans(cfg, books, positions);
  const nearest = open[0];
  const pools = Object.fromEntries(cfg.markets.map((m) => [m.key, [positions[m.key].borrowShares, positions[m.key].collateral].map(String)]));
  const dark = unread(cfg, books, positions);
  const next = { ...watch, pools, lost: dark.length > 0 ? (watch.lost ?? now) : null };
  const before = watch.pools;

  // A repayment shrinks the debt and a withdrawal shrinks the collateral. A liquidation does both at once.
  for (const m of cfg.markets) {
    const [debt, collateral] = (before?.[m.key] ?? ["0", "0"]).map(BigInt);
    const after = positions[m.key];
    if (debt > 0n && after.borrowShares < debt && after.collateral < collateral) {
      say.push(`The loan at ${shortened(watch.address)} got smaller, and so did its collateral. If that wasn’t you, it was liquidated. See what’s left:\n${link(site, watch.address)}`);
    }
  }
  const had = before && Object.values(before).some(([debt]) => debt !== "0");
  if (had && !nearest && dark.length === 0 && say.length === 0) say.push(`There’s no open loan at ${shortened(watch.address)} any more. I’ll keep watching in case you open another.`);
  if (before && Object.keys(before).length === 0 && !nearest && dark.length === 0) say.push(`I’ve looked at ${shortened(watch.address)} now, and there’s no open loan there in the three pools I know. If you expected one, check it’s the right address.`);
  if (before && !had && nearest) say.push(`I can see a loan at ${shortened(watch.address)}: ${standing(nearest)}\n\nI’ll warn you ${watch.within}% before that.`);

  if (had && watch.lost !== null && next.lost === null && now - watch.lost >= BLIND) say.push(`I can check your loans again.${nearest ? ` ${shortened(watch.address)}: ${standing(nearest)}` : ""}`);

  if (dark.length > 0 && now - next.lost >= BLIND && watch.told < next.lost + BLIND) {
    say.push(`I haven’t been able to read a price for your ${dark.map((m) => m.loanToken.name).join(" and ")} loan at ${shortened(watch.address)} for ${Math.floor((now - next.lost) / 60)} minutes, so it isn’t being watched. I’m still trying. You can look yourself:\n${link(site, watch.address)}`);
  }

  // Each loan has its own line, so a second one can't hide behind the first.
  next.levels = Object.fromEntries(dark.filter((m) => m.key in (watch.levels ?? {})).map((m) => [m.key, watch.levels[m.key]]));
  for (const loan of open) {
    const key = loan.m.key;
    const level = watch.levels?.[key] ?? null;
    const line = crossed(loan.room, watch.within);
    const warn = () => say.push(danger(loan, watch, site));
    if (line !== null && (level === null || line < level)) {
      warn();
      next.levels[key] = line;
    } else if (level === null) {
      continue;
    } else if (loan.room > watch.within + CLEAR) {
      say.push(`Your ${loan.m.loanToken.name} loan at ${shortened(watch.address)} is back to ${points(loan.room)}% from liquidation. I’ll tell you if it gets close again.`);
    } else if (loan.room > level + REARM) {
      next.levels[key] = line ?? watch.within; // further off, so the lines in between can warn again
    } else {
      next.levels[key] = level;
      if (level <= 5 && now - watch.told >= NAG) warn();
    }
  }

  if (say.length === 0 && nearest && now - watch.told >= HELLO) say.push(`Still watching ${shortened(watch.address)}. ${standing(nearest)}`);
  if (say.length > 0) next.told = now;
  return { say, next, room: nearest?.room ?? Infinity };
}

/** Nothing could be read. Say so once, when it has gone on long enough to matter. */
export function blind(watch, now, site) {
  if (watch.lost === null) return { say: [], next: { ...watch, lost: now } };
  const loan = Object.values(watch.pools ?? {}).some(([debt]) => debt !== "0");
  const due = loan && now - watch.lost >= BLIND && watch.told < watch.lost + BLIND;
  return {
    say: due ? [`I haven’t been able to check your loan at ${shortened(watch.address)} for ${Math.floor((now - watch.lost) / 60)} minutes, so it isn’t being watched. I’m still trying. You can look yourself:\n${link(site, watch.address)}`] : [],
    next: due ? { ...watch, told: now } : watch,
  };
}
