// Keeps the alerts going. Listens to Telegram, and looks at every loan twice a minute.
//
//   TELEGRAM_TOKEN   from @BotFather. Required, and never printed.
//   DATA             where the list of watches is kept. A file, saved after every change. Required.
//   OWNER            a chat number to tell when the service itself is in trouble
//   PORT             answers /health there, for something outside to keep an eye on
//   PING             an address to call after every good look, at a service that raises
//                    the alarm when the calls stop. Silence is the one failure nobody sees.

import http from "node:http";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as p from "../cli/webapp/pool.js";
import { pause, reader } from "../cli/webapp/base.js";
import { answer } from "./bot.js";
import { blind, look } from "./rules.js";

const SITE = "https://interest.fred.cash";
const EVERY = 30_000;
const STALE = 90; // seconds. Base makes several blocks a second, so older than this is a stuck endpoint.
const TOGETHER = 400; // addresses in one read. Every endpoint took 500 when this was measured.
const QUEUE = 5; // messages from one person waiting to be answered. More than that are dropped.
const PACE = 40; // milliseconds between people. Telegram takes about 30 messages a second from one bot.
const PATIENCE = 5; // seconds. Asked to wait longer, a message is left for the next round and its fresh figures.
const seconds = () => Math.floor(Date.now() / 1000);
const log = (...words) => console.log(new Date().toISOString(), ...words);

/** Reads many addresses, from the first endpoint whose answer is both whole and fresh. */
export function readerOf(cfg, clock = seconds) {
  const each = cfg.rpc.map((url) => reader({ ...cfg, rpc: [url] }));
  return async function read(addresses) {
    let cause;
    for (const one of each) {
      try {
        const positions = [];
        let books, now = Infinity;
        for (let i = 0; i === 0 || i < addresses.length; i += TOGETHER) {
          const some = addresses.slice(i, i + TOGETHER);
          const answer = await one.books(some.flatMap((a) => cfg.markets.map((m) => ({ to: cfg.morpho, data: p.read.position(m, a) }))));
          if (Math.abs(clock() - answer.now) > STALE) throw new Error(`answered for ${clock() - answer.now} seconds ago`);
          books ??= answer.books;
          now = Math.min(now, answer.now);
          some.forEach((_, n) => positions.push(Object.fromEntries(cfg.markets.map((m, k) => [m.key, p.decodePosition(answer.rest[n * cfg.markets.length + k])]))));
        }
        return { now, books, positions };
      } catch (error) {
        cause = error;
      }
    }
    throw new Error("No endpoint gave a fresh answer.", { cause });
  };
}

/** Watches in memory, saved whole after every change. Written beside the old file first, so a crash can't leave half of one. */
export function fileStore(file) {
  const key = (chat, address) => `${chat}:${address.toLowerCase()}`;
  let watches = new Map();
  try {
    watches = new Map(JSON.parse(readFileSync(file, "utf8")).map((w) => [key(w.chat, w.address), w]));
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`${file} can’t be read, so nothing was started. Losing it would silently stop people’s alerts.`, { cause: error });
    mkdirSync(path.dirname(file), { recursive: true });
  }
  const save = () => {
    writeFileSync(file + ".new", JSON.stringify([...watches.values()]), { mode: 0o600 });
    renameSync(file + ".new", file);
  };
  return {
    all: async () => [...watches.values()],
    count: async () => watches.size,
    of: async (chat) => [...watches.values()].filter((w) => w.chat === chat),
    put: async (...list) => {
      for (const w of list) watches.set(key(w.chat, w.address), w);
      if (list.length > 0) save();
    },
    drop: async (chat, address) => (watches.delete(key(chat, address)), save()),
    forget: async (chat) => {
      for (const [k, w] of watches) if (w.chat === chat) watches.delete(k);
      save();
    },
  };
}

/** Telegram, as far as this needs it. Text is sent plain, so nothing in it can turn into a link or a style. */
export function telegram(token, fetcher = fetch) {
  async function call(method, body, ms = 15_000) {
    const response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms),
    });
    const reply = await response.json();
    if (reply.ok) return reply.result;
    throw Object.assign(new Error(`${method}: ${reply.description}`), { code: reply.error_code, wait: reply.parameters?.retry_after });
  }
  return {
    call,
    pressed: (id) => call("answerCallbackQuery", { callback_query_id: id }).catch(() => {}),
    edited: (chat, message, buttons) => call("editMessageReplyMarkup", { chat_id: chat, message_id: message, reply_markup: { inline_keyboard: buttons } }).catch(() => {}),
    async send(chat, text, buttons) {
      const body = { chat_id: chat, text, link_preview_options: { is_disabled: true }, ...(buttons && { reply_markup: { inline_keyboard: buttons } }) };
      for (let tries = 0; ; tries++) {
        try {
          return await call("sendMessage", body);
        } catch (error) {
          if (error.code === 403 && /blocked by the user|deactivated/i.test(error.message)) throw Object.assign(error, { gone: true });
          const refused = error.code >= 400 && error.code < 500 && error.code !== 429;
          if (tries === 3 || refused || error.name === "TimeoutError" || error.wait > PATIENCE) throw error; // the next look tries again
          await pause((error.wait ?? 2 ** tries) * 1000);
        }
      }
    },
  };
}

/** Looks at every watch once. A watch is saved only after its message was delivered, so a failure means twice, never never. */
export async function round({ cfg, store, read, send, now, site = SITE, pace = PACE }) {
  const watches = await store.all();
  const addresses = [...new Set(watches.map((w) => w.address.toLowerCase()))];
  let reading = null;
  if (addresses.length > 0) {
    try {
      reading = await read(addresses);
    } catch (error) {
      log("couldn’t read Base:", error.cause?.message ?? error.message);
    }
  }
  const result = { watching: watches.length, read: reading !== null || addresses.length === 0, said: 0, failed: 0, unsaved: false };
  // A full disk is no reason to stop warning people. What changed is still in memory.
  const saving = (work) => work.catch((error) => ((result.unsaved = true), log("couldn’t save:", error.message)));
  const quiet = [], due = new Map(); // chat → what to tell them
  const place = new Map(addresses.map((a, i) => [a, i]));
  for (const seen of watches) {
    // They may have stopped, or changed the distance, while this was reading. Or been answered from a newer block than this one.
    const watch = (await store.of(seen.chat)).find((w) => w.address === seen.address);
    if (!watch || (reading && reading.now < (watch.seen ?? 0))) continue;
    const { say, next, room = 0 } = reading ? look(cfg, watch, reading.books, reading.positions[place.get(watch.address.toLowerCase())], now(), site) : blind(watch, now(), site);
    if (say.length === 0 && JSON.stringify(next) === JSON.stringify(watch)) continue;
    if (reading) next.seen = reading.now;
    if (say.length === 0) quiet.push(next);
    else due.set(watch.chat, [...(due.get(watch.chat) ?? []), { watch, say, next, room }].sort((a, b) => a.room - b.room));
  }
  await saving(store.put(...quiet));

  // Nearest to liquidation first. Nobody waits for the person before them.
  await Promise.all([...due.values()].sort((a, b) => a[0].room - b[0].room).map(async (list, i) => {
    await pause(i * pace);
    for (const { watch, say, next } of list) {
      const same = async () => (await store.of(watch.chat)).includes(watch); // false once they've pressed something
      try {
        for (const text of say) {
          if (!(await same())) break;
          await send(watch.chat, text);
          result.said++;
        }
        if (await same()) await saving(store.put(next));
      } catch (error) {
        if (error.gone) return saving(store.forget(watch.chat));
        log("couldn’t deliver a message:", error.message);
        if (error.code === 400 || error.code === 403) continue; // about this one person, not the service
        result.failed++;
        if (error.name === "TimeoutError") return; // Telegram isn't answering for them, so the rest waits for the next look
      }
    }
  }));
  return result;
}

/** Answers people side by side and each person in order, so nobody waits behind a stranger's flood. */
export function lines(respond) {
  const waiting = new Map(); // chat → how many, and the last of them
  return (update) => {
    const chat = (update.message ?? update.callback_query?.message ?? update.my_chat_member)?.chat?.id;
    const line = waiting.get(chat) ?? { count: 0, last: Promise.resolve() };
    if (line.count >= QUEUE && !update.my_chat_member) return line.last;
    line.count++;
    line.last = line.last.then(() => respond(update)).finally(() => --line.count === 0 && waiting.delete(chat));
    waiting.set(chat, line);
    return line.last;
  };
}

async function main() {
  const token = process.env.TELEGRAM_TOKEN;
  if (!token) throw new Error("Set TELEGRAM_TOKEN to the token @BotFather gave you.");
  const cfg = p.loadConfig(JSON.parse(readFileSync(new URL("../cli/webapp/markets.json", import.meta.url))));
  if (process.env.INTEREST_RPC) cfg.rpc = [process.env.INTEREST_RPC, ...cfg.rpc];
  const bot = telegram(token);
  if (!process.env.DATA) throw new Error("Set DATA to the file the list of watches is kept in, on a disk that survives a restart.");
  const file = path.resolve(process.env.DATA);
  if (!existsSync(file)) throw new Error(`${file} isn’t there. If people are being watched, find it before starting: they’d get no warnings. If this is the very first start, create it with [] in it.`);
  const owner = (text) => (process.env.OWNER ? bot.send(Number(process.env.OWNER), text).catch((error) => log("couldn’t tell OWNER:", error.message)) : undefined);

  const me = await bot.call("getMe", {});
  // Another copy stops when it's told of this one. Then the list can be read without missing anything that copy was saving.
  await bot.call("getUpdates", { timeout: 1 });
  await pause(5000);
  const store = fileStore(file);
  const read = readerOf(cfg);
  const on = { cfg, store, read, send: bot.send, pressed: bot.pressed, edited: bot.edited, now: seconds, site: SITE };
  // What people see before they press Start. Telegram keeps it, so failing here does no harm.
  await Promise.allSettled([
    bot.call("setMyShortDescription", { short_description: "Warns you before a BTC loan on Morpho is liquidated. It only reads, and never asks for a key." }),
    bot.call("setMyDescription", { description: "Send me the address your BTC loan is in, and I’ll message you before it’s liquidated.\n\nI cover cbBTC loans in USDC and EURC on Morpho, on Base. I can only read. I’ll never ask for a key, a recovery phrase or a signature." }),
    bot.call("setMyCommands", { commands: [{ command: "list", description: "What I’m watching for you" }, { command: "stop", description: "Stop, and forget me" }, { command: "privacy", description: "What I keep about you" }] }),
  ]);
  log(`@${me.username} is watching ${(await store.all()).length} addresses`);
  owner(`Started. Watching ${(await store.all()).length} addresses.`);
  let last = Math.floor(statSync(file).mtimeMs / 1000); // Base was last read then, also from before a restart
  let heard = seconds(); // Telegram last answered
  let through = seconds(); // a message last got through, or there was none to send

  if (process.env.PORT) {
    http
      .createServer(async (_, res) => {
        const ago = seconds() - Math.min(last, heard, through);
        res.writeHead(ago < 300 ? 200 : 503, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
        res.end(JSON.stringify({ ok: ago < 300, checked_seconds_ago: ago }));
      })
      .listen(Number(process.env.PORT));
  }

  const line = lines((u) => answer(u, on).catch((error) => (error.gone ? undefined : log("couldn’t answer:", error.message))));
  const listening = (async () => {
    for (let offset = 0; ; ) {
      try {
        const updates = await bot.call("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "callback_query", "my_chat_member"] }, 65_000);
        heard = seconds();
        for (const u of updates) {
          offset = u.update_id + 1;
          line(u);
        }
      } catch (error) {
        if (error.code === 401) throw new Error("Telegram doesn’t accept this token.");
        log("couldn’t ask Telegram:", error.message);
        if (error.code === 409) {
          await Promise.race([owner("Another copy of me is running with the same token, so this one has stopped."), pause(2000)]);
          throw new Error("Stopped, because another copy is running with the same token.");
        }
        await pause(5000);
      }
    }
  })();

  let troubled = false;
  const checking = (async () => {
    for (;;) {
      const start = Date.now();
      const away = (await store.all()).filter((w) => w.lost === null).map((w) => ({ ...w, lost: last }));
      if (seconds() - last > 600) await store.put(...away).catch((error) => log("couldn’t save:", error.message)); // stopped, asleep or cut off since then
      const r = await round(on);
      if (r.read) last = seconds();
      if (r.read && !r.unsaved) utimesSync(file, last, last);
      if ((r.failed === 0 || r.said > 0) && !r.unsaved) through = seconds();
      if (process.env.PING && seconds() - Math.min(last, heard, through) < 120) fetch(process.env.PING, { signal: AbortSignal.timeout(10_000) }).catch(() => {});
      if (!r.read && seconds() - last > 600 && !troubled) (troubled = true), owner("I haven’t been able to read Base for 10 minutes. Nobody’s loan is being watched.");
      if (r.read && troubled) (troubled = false), owner("Reading Base again.");
      await pause(Math.min(EVERY, Math.max(1000, EVERY - (Date.now() - start))));
    }
  })();
  await Promise.race([listening, checking]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
