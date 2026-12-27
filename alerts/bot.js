// The conversation: someone sends an address, picks how early to be warned, or
// stops. Sending, storing and reading Base are passed in, see run.js.

import { CHOICES, DEFAULT_WITHIN, loans, look, shortened, standing, unread } from "./rules.js";

export const MOST = 5; // addresses for one person
const FULL = 5000; // addresses in all, which is what one copy can look at in time
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-zA-Z])/g; // not the start of a transaction hash
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

const HOW = "I check about twice a minute, and I’ll message you again as it gets closer. BTC can still move faster than a warning, so leave yourself room. While you have a loan, you’ll hear from me at least once a week. If you don’t, I’ve stopped working.";
const NEVER = "I can only read. I’ll never ask for a key, a recovery phrase or a signature, and nobody here will message you first.";
const HELP = `Send me the address your loan is in. It starts with 0x.\n\nI’ll warn you before a BTC loan on Morpho is liquidated: cbBTC against USDC or EURC, or USDC against cbBTC, on Base.\n\n${NEVER}\n\n/list shows what I’m watching\n/stop makes me stop and forget you\n/privacy says what I keep`;
const PRIVACY = "I keep your Telegram chat number, the addresses you send, how early you want to be warned, what each address owed and held when I last looked, and what I last told you. I don’t keep your name.\n\nTo read the loans, I send the addresses, without your chat number, to public Base endpoints run by Coinbase, Allnodes, Tenderly and dRPC. Telegram carries the messages. Nobody else gets any of it.\n\n/stop deletes everything. If I’m watching several addresses, it asks which one, or all of them. Blocking me deletes everything too.";

const choices = (address, within) => [
  CHOICES.map((n) => ({ text: n === within ? `${n}% ✓` : `${n}%`, callback_data: `w:${n}:${address}` })),
  [{ text: "Stop watching", callback_data: `x:${address}` }],
];

/** Every loan in words, including one whose price can't be read. */
const owed = (cfg, books, positions) => [
  ...loans(cfg, books, positions).map((l) => `You owe ${standing(l)}`),
  ...unread(cfg, books, positions).map((m) => `There’s a ${m.loanToken.name} loan there too, but I can’t read a price for it right now, so I’m not watching that one yet.`),
];

/** Answers one update from Telegram. */
export async function answer(update, on) {
  const gone = update.my_chat_member;
  if (gone) return gone.new_chat_member?.status === "kicked" ? on.store.forget(gone.chat.id) : undefined;

  const press = update.callback_query;
  if (press) {
    await on.pressed(press.id);
    return press.message?.chat?.type === "private" ? button(press.message.chat.id, String(press.data), on, press.message.message_id) : undefined;
  }

  const message = update.message;
  if (message?.chat?.type !== "private" || typeof message.text !== "string") return;
  const chat = message.chat.id, text = message.text.trim();
  if (/^\/stop\b/i.test(text)) return stop(chat, on);
  if (/^\/list\b/i.test(text)) return list(chat, on);
  if (/^\/privacy\b/i.test(text)) return on.send(chat, PRIVACY);
  const found = text.match(ADDRESS) ?? [];
  for (const address of found.filter((a, i) => found.findIndex((b) => same(a, b)) === i).slice(0, MOST + 1)) await follow(chat, address, on);
  if (found.length > 0) return;
  return on.send(chat, /0x/i.test(text) ? "That isn’t a whole address. It starts with 0x and has 40 more letters and numbers. Copy it from your wallet and send it again." : HELP);
}

async function follow(chat, address, on) {
  const mine = await on.store.of(chat);
  const known = mine.find((w) => same(w.address, address));
  if (!known && mine.length >= MOST) return on.send(chat, `I’m already watching ${MOST} addresses for you, and that’s the most I can. /list shows them, and you can stop one there.`);
  if (!known && (await on.store.count?.()) >= FULL) return on.send(chat, "I’m watching as many addresses as I can right now, so I can’t take this one. Please use another alert as well, and try me again later.");
  const watch = known ?? { chat, address, within: DEFAULT_WITHIN, levels: {}, pools: {}, told: on.now(), lost: null };
  await on.store.put(watch); // on file before anything can fail. No pools yet means they're still owed what was found.

  let reading = null;
  try {
    reading = await on.read([address]);
  } catch {}
  if (!reading) return on.send(chat, `I’ll watch ${shortened(address)}, but Base isn’t answering me right now. I’ll look as soon as it does.\n\n${NEVER}`, choices(address, watch.within));
  const positions = reading.positions[0];
  const open = owed(on.cfg, reading.books, positions);
  const before = Object.keys(watch.pools ?? {}).length > 0 ? watch : { ...watch, pools: null }; // the reply below says what's there
  const { say, next } = look(on.cfg, before, reading.books, positions, on.now(), on.site);
  const seen = open.length > 0 ? open.join("\n\n") : `There’s no open loan there yet in the three pools I know. When there is, I’ll tell you I’ve seen it. Check it’s the right address:\n${address}`;
  await on.send(chat, `I’m watching ${shortened(address)}.\n\n${seen}\n\nI’ll warn you when it’s ${next.within}% from liquidation. ${HOW}\n\n${NEVER}`, choices(address, next.within));
  for (const text of say) await on.send(chat, text);
  if ((await on.store.of(chat)).includes(watch)) await on.store.put({ ...next, seen: reading.now });
}

async function button(chat, data, on, pressed) {
  const mine = await on.store.of(chat);
  if (data === "x:all") return stopped(chat, on);
  const [, kind, percent, address] = data.match(/^(?:(w):(\d+):|x:)(0x[0-9a-fA-F]{40})$/) ?? [];
  const watch = address && mine.find((w) => same(w.address, address));
  if (!watch) return on.send(chat, "I’m not watching that address any more. Send it to me to start again.");
  if (kind !== "w") {
    await on.store.drop(chat, watch.address);
    return on.send(chat, `Stopped. I’m not watching ${shortened(watch.address)} any more, and I’ve deleted it.`);
  }
  if (!CHOICES.includes(Number(percent))) return;
  await on.store.put({ ...watch, within: Number(percent), levels: {} }); // measured afresh at the next look
  await on.edited?.(chat, pressed, choices(watch.address, Number(percent)));
  return on.send(chat, `I’ll warn you when ${shortened(watch.address)} is ${percent}% from liquidation.`);
}

async function list(chat, on) {
  const mine = await on.store.of(chat);
  if (mine.length === 0) return on.send(chat, `I’m not watching anything for you.\n\n${HELP}`);
  let reading = null;
  try {
    reading = await on.read(mine.map((w) => w.address));
  } catch {}
  for (const [i, w] of mine.entries()) {
    const open = reading ? owed(on.cfg, reading.books, reading.positions[i]) : null;
    const state = !open ? "Base isn’t answering me right now." : open.length > 0 ? open.join("\n") : "No open loan.";
    await on.send(chat, `${w.address}\n\n${state}\n\nWarning at ${w.within}%.`, choices(w.address, w.within));
  }
}

async function stop(chat, on) {
  const mine = await on.store.of(chat);
  if (mine.length < 2) return stopped(chat, on);
  return on.send(chat, "Which one should I stop watching?", [...mine.map((w) => [{ text: shortened(w.address), callback_data: `x:${w.address}` }]), [{ text: "All of them", callback_data: "x:all" }]]);
}

async function stopped(chat, on) {
  await on.store.forget(chat);
  return on.send(chat, "Stopped. I’ve deleted everything I had about you. Send me an address if you want to start again.");
}
