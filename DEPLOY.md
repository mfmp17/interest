# Releasing

There is no server to run. A release is two things: binaries on GitHub, and static files on Vercel. Do them in this order, because the installer refuses a release that has no checksums.

## 1. Release the command

```bash
./build.sh 0.4.0
gh release create v0.4.0 \
    dist/fred.cash_darwin_arm64 dist/fred.cash_darwin_amd64 \
    dist/interest_darwin_arm64 dist/interest_darwin_amd64 \
    dist/SHA256SUMS \
    --title v0.4.0 --notes "what changed"
```

Without `SHA256SUMS`, `fred.cash update` and the installer both stop and install nothing. Releases up to v0.3.0 don't have it.

## 2. Deploy the site

Merge to `main` first, and wait for the tests on GitHub to pass. The About page says the code is public and tested.

```bash
./sync-app.sh
cd site
vercel          # a preview, visible only to you
vercel --prod   # live
```

The `site` project serves two things, chosen by hostname in `site/vercel.json`:

| Host | Serves |
|---|---|
| `get.fred.cash` | the installer |
| any other host on the project | the app, at `/`, and its pages at `/how`, `/risks`, `/check` and `/about` |

The site isn't offered in the UK, Russia, Belarus or North Korea. The rules with `x-vercel-ip-country` in `site/vercel.json` show people there `closed.html`, or `closed.sh` for the installer. The two redirects close the same pages at their file addresses, such as `/app/index.html`, because Vercel serves a file before it looks at rewrites. `/position` stays open to everyone and only offers what's needed to repay, add to a loan or withdraw. If the list changes, change the words in `closed.html`, `closed.sh`, `about.html` and the README too.

Vercel serves a file before it looks at rewrites, so never add `site/public/index.html`: `curl get.fred.cash | bash` would run a web page. A test in `site/api` guards this.

## 3. DNS

In Namecheap, under Advanced DNS for `fred.cash`:

| Type | Host | Value |
|---|---|---|
| A | `get` | `76.76.21.21` |
| A | the app's name, for example `interest` | `76.76.21.21` |

Then add the app's hostname to the `site` project: `vercel domains add interest.fred.cash site`. Leave the apex and `otc` records alone, they belong to another project.

Leave `api.fred.cash` where it is unless the old backend is finished for good. `interest legacy` uses that name to reach it, so moving it would cut off anyone with a receipt. Once nobody is owed anything, point it at Vercel and add it to the project, and versions up to 0.3.0 will be told to update instead of failing.

## 4. Check it

```bash
curl -fsSL https://get.fred.cash | head -1        # must print #!/usr/bin/env bash
curl -fsSL https://get.fred.cash | bash
interest doctor
curl -sI https://interest.fred.cash | grep -i content-security-policy
```

## If something is wrong

- **The app says it can't reach Base.** Public endpoints rate-limit. Add a dedicated one to `rpc` in `cli/webapp/markets.json` and to `connect-src` in `site/vercel.json`. A test fails if you change one and not the other. A key in a public page can be read by anyone, so restrict it to your domain with the provider.
- **`interest doctor` says a market doesn't match.** Don't sign anything. The pinned addresses and the chain disagree, and one of them has been changed.
- **A new file isn't found online, though it works locally.** Every file the app needs has to match a rule in `site/vercel.json`. A test in `site/api` checks that.
- **The site has to come down.** `vercel rollback`. Loans aren't affected: they live in Morpho's contracts, and people can manage them at app.morpho.org or with the command.
