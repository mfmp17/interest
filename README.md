# interest

Borrow euros or dollars against BTC, or borrow BTC against dollars. Works in the browser at [interest.fred.cash](https://interest.fred.cash), and from the terminal.

```
$ interest

  BTC is $48,580. Live from Base, block 74,643,661.

  Borrow dollars or euros against BTC
    USDC     4.97% a year   $12.9M to borrow
    EURC     1.16% a year   €405K to borrow

  Borrow BTC against dollars
    BTC      0.03% a year   none to borrow: nobody is lending BTC here yet

  Lend
    USDC     4.40% a year
    ...
```

Loans live in [Morpho](https://morpho.org)'s contracts on Base. Your own wallet signs every step. There is no server in the middle, no account, and this app never holds your money or your keys. Read [what can go wrong](https://interest.fred.cash/risks) before you use it. It isn't offered to people in the United Kingdom, Russia, Belarus or North Korea.

## Commands

```
interest                      today's rates, both ways
interest borrow 5000          borrow dollars against BTC (add eurc for euros)
interest borrow 0.1 btc       borrow BTC against dollars
interest lend 1000            lend dollars and earn what borrowers pay
interest position 0x…         what you owe, what you've lent, and when you'd be liquidated
interest watch                tell you before a loan is liquidated
interest repay                pay back a loan in the app
interest withdraw             take out what you've lent, or your collateral
interest app                  open the app
```

`borrow`, `lend`, `repay` and `withdraw` open the app on `127.0.0.1`, filled in and ready, because that's where your browser wallet can sign. The command itself never sees a key.

For scripts: `interest rates --json`, and `interest watch --once`, which exits with 2 when a loan is in danger.

The binary is installed as both `interest` and `fred.cash`.

## The markets

Three, and only these. They are pinned in [`cli/webapp/markets.json`](cli/webapp/markets.json), and `interest doctor` checks them against the chain.

| Borrow | Against | Liquidated at | Morpho market |
|---|---|---|---|
| USDC | cbBTC | 86% | `0x9103c3b4…4191836` |
| EURC | cbBTC | 86% | `0x67ebd84b…e95f049e` |
| cbBTC | USDC | 86% | `0x5ffa12c8…ac2915b` |

The app won't offer a loan above 75%. A 13% fall in BTC liquidates one that size, and on 3 December 2026 that took about 12 hours. Past 90% lent out, Morpho's rate climbs every day, so the app also refuses any loan that would take a pool past that, except small ones (under 0.5% of the pool). Rates are set by supply and demand and are never fixed or guaranteed.

Token approvals are for the exact amount, never unlimited. Each step is run against the chain before your wallet is asked to sign it, and counts as done only when the contract shows it. A step that might already be on its way is looked for, never sent again.

## Layout

```
cli/            the command (Go)
  webapp/       the app: plain HTML, CSS and JS with no dependencies, embedded in the command
  pool.go       market maths for the command
  webapp/pool.js  the same maths for the app, plus the bytes a wallet signs
  webapp/*.html  the app, and the pages that explain it
alerts/         a Telegram bot that warns people before a loan is liquidated. See alerts/README.md
tools/          history.mjs works out how loans of each size have fared since 2020
site/           what Vercel serves: the installer, and a copy of the app
web/install.sh  source of the installer
backend/        the first product, a custodial fixed-rate service. Closed. See backend/DEPLOY.md
api/            an early API stub, unused
```

Edit the app in `cli/webapp`, then run `./sync-app.sh` to copy it to `site`. CI fails if they differ.

## Develop

```bash
cd cli
go run . app                  # the app, on this computer
INTEREST_RPC=https://… go run .   # use your own Base endpoint
go test ./...
node --test pool.test.mjs page.test.mjs
```

Before a release, bring the two dated figures up to date: run `node tools/history.mjs > cli/webapp/history.json`, and change `pastYear` in `cli/webapp/markets.json` to Morpho's one-year averages and the year's highest hourly rate. The same figures are written out in `how.html` and `risks.html`.

The Go tests and `pool.test.mjs` read the same on-chain snapshot, so the command and the app can't drift apart. `page.test.mjs` drives the real page in Chrome against a simulated Base, with a wallet that loses replies, forgets prompts and fails halfway.

`fork.test.mjs` runs the exact transactions people sign against the real contracts, on a private copy of Base. It needs [Foundry](https://getfoundry.sh):

```bash
anvil --fork-url https://mainnet.base.org --port 8555 --chain-id 8453 --auto-impersonate
FORK_RPC=http://127.0.0.1:8555 node --test fork.test.mjs
```

To release, see [DEPLOY.md](DEPLOY.md).
