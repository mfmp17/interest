# The old fixed-rate backend

This is the first product: a server that takes USDC, holds it, and pays 8% over a year or 5% up front. **It is closed to new deposits, and the current `interest` command doesn't use it.** It's kept so that any position it holds can still be claimed and withdrawn.

It pays a fixed rate from a wallet that whoever runs it has to fund, so leave it closed.

## Settings

```bash
FRED_RPC_URL=<Base mainnet endpoint>
FRED_MASTER_SEED_HEX=<hex seed for deposit addresses>
FRED_TREASURY_PRIVATE_KEY=<hot wallet private key, with or without 0x>
FRED_ADMIN_TOKEN=<for the recovery endpoints>
FRED_STATE_PATH=/data/mainnet-state.json
```

| Setting | Default | What it does |
|---|---|---|
| `FRED_DEPOSITS_OPEN` | off | `1` lets people open new positions |
| `FRED_LOCK_SECONDS` | `31536000` | the lock, over which the whole year's interest is paid |
| `FRED_CANARY` | off | `1` allows a shorter lock on mainnet |
| `FRED_CONFIRMATIONS` | `25` | blocks to wait, about 5 seconds on Base |
| `FRED_FIRST_RUN` | off | `1` lets a brand-new server create its keys and an empty ledger. Remove it after the first start |

The whole year's interest is paid over the lock, however short it is. With a 365-second lock anyone could take 8% every six minutes, so on mainnet the server refuses to start with one unless `FRED_CANARY=1`. Only do that where nobody else can reach it.

## How it protects the ledger

- It won't start if the state file is damaged, unreadable or missing, or if its keys are. It used to start empty.
- A payout is signed and saved before it's sent. If a reply is lost or the server restarts, the same signed transfer is sent again, and it can only land once. It counts as paid when Base confirms it.
- While deposits are closed, money sent to an old address isn't credited. The same goes for a top-up from an address that didn't open the position. Both are logged as `ADMIN_ALERT ... not_credited`, to be sent back.
- Withdrawing pays the principal and any interest not yet claimed.
- After an outage the scanner catches up in slices and saves each one.
- If gas has outgrown a payout, the same transfer is signed again at a higher fee with the same nonce, so only one of them can land.

If a payout stays stuck, the log says why (`ADMIN_ALERT ... payout_not_sent`), most often because the treasury is out of ETH. If you've checked on Basescan that it can never land, clear it so it can be made again:

```bash
curl -H "x-admin-token: $FRED_ADMIN_TOKEN" https://<backend-host>/v1/admin/positions/<id>/payout
curl -X POST -H "x-admin-token: $FRED_ADMIN_TOKEN" "https://<backend-host>/v1/admin/positions/<id>/clear-payout?tx=<its hash>"
```

The state file is the only record of who is owed what. Back it up off the volume.

## Railway notes

Deploy from this `backend/` directory so Railway sees the Dockerfile:

```bash
cd ~/fred/backend
railway init
railway up
```

Add a Railway volume mounted at:

```txt
/data
```

Set:

```txt
FRED_STATE_PATH=/data/mainnet-state.json
```

Do not use ephemeral container filesystem for production state. The receipt token lives client-side; the position/lock state lives here. Losing state means losing the backend's record of anonymous deposits.

## Health/status

```bash
curl https://<backend-host>/health
curl https://<backend-host>/v1/status
```
