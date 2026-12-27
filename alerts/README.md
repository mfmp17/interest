# Loan alerts

A Telegram bot that messages people before a BTC loan is liquidated. It covers the three pools on [interest.fred.cash](https://interest.fred.cash), including loans opened elsewhere. Someone sends it an address, or taps a link that already has the address in it. It can only read.

| File | What's in it |
|---|---|
| `rules.js` | What to say and when. No network and no storage. |
| `bot.js` | The conversation: start, change the distance, stop. |
| `run.js` | Reads Base, sends messages, keeps the list. |

It uses the app's own maths (`cli/webapp/pool.js`) and has no dependencies.

```bash
node --test alerts/rules.test.mjs alerts/bot.test.mjs alerts/run.test.mjs
```

## What it does

- Looks at every loan twice a minute, and warns at the distance the person picked (10%, 15% or 25%), then again at 15, 10, 5 and 2%, and when the loan can be liquidated.
- Says how much to repay or add.
- Says so if a loan got smaller together with its collateral, which is what a liquidation looks like.
- Says so when it hasn't been able to look for ten minutes, and when it can again.
- Writes at least once a week to anyone with a loan, so that silence means something.

A warning can still come too late. On 4 December 2026 the price these pools use fell 5% in two and a half minutes. The bot says so, and so should anything written about it.

## Running it

One copy, on a machine that's always on, with a disk that survives a restart and something that starts it again if it stops. It asks Telegram for messages, so it needs no public address.

| Setting | |
|---|---|
| `TELEGRAM_TOKEN` | From [@BotFather](https://t.me/BotFather). Required. |
| `DATA` | The file the list is kept in. The image sets it to `/data/watches.json`. |
| `OWNER` | Your own chat number. It tells you when the service itself is in trouble. |
| `PING` | An address to call after every good look, at a service such as [Healthchecks](https://healthchecks.io) that raises the alarm when the calls stop. |
| `INTEREST_RPC` | A Base endpoint of your own, tried before the public ones. |
| `PORT` | Answers `/health` there. |

It refuses to start if the list isn't there, because starting with an empty one would silently drop everyone. The very first time, create it:

```bash
echo '[]' > /data/watches.json
```

Once it's running, put the bot's link in `cli/webapp/markets.json` as `"alerts": "https://t.me/the_bot"`. The app then offers it next to every open loan. Until then the app doesn't mention alerts at all.

On the same day, change two pages, or they stop being true:

- `risks.html`: "Nobody warns you first" becomes "Nobody warns you first, unless you've asked our Telegram bot to".
- `about.html`, a new line in the privacy list: "If you turn on alerts, our server keeps your Telegram chat number, the addresses you send, how early you want to be warned, and what each address owed when it last looked. `/stop` deletes it."

Only ever run one copy with a given token. Telegram would split messages between them, and each keeps its own list. So the newest copy takes over, and an older one that notices it tells `OWNER` and stops. If the live one is pushed out that way, being started again puts it back in charge.
