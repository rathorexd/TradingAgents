# Setup and how-to: the Indian options and paper trading work

This repository is TradingAgents (Tauric Research, Apache-2.0) with an Indian market layer added on the branch
`india-trading-platform`: NSE data tools, a paper trading account, option strategies with tests, swing rules, an
intraday tick run and live screens. **Everything trades virtual money. Nothing here can send an order to a broker.**

- This file: getting it running and the commands you will use most.
- [HANDOVER.md](HANDOVER.md): where the options code is, what has been tested, what was found, and what is open.
  Written so that an AI coding assistant can pick the work up.
- [docs/trading-guide.md](docs/trading-guide.md): the full guide, with every result.

## 1. What you need

- Linux, or Windows with WSL (Ubuntu). It was built and run on WSL only; macOS and plain Windows are untested.
- Node 22 or newer, with npm. Bun 1.4.5 comes with `npm ci`; you do not install it yourself.
- An internet connection from India. NSE's website filters automated clients and may refuse other locations
  (not tested from outside India).
- Optional: an Upstox account with an API access token, for live ticks and for past option prices by the minute.

## 2. Install

```sh
git clone https://github.com/rathorexd/TradingAgents.git
cd TradingAgents
git checkout india-trading-platform
npm ci
alias tradingagents-in="$PWD/node_modules/.bin/bun $PWD/src/cli/main.tsx"
tradingagents-in options strategies        # prints the eleven strategies: the install works
```

Put the `alias` line in `~/.bashrc` (with the full path written out) to keep it. Every command in the guide starts
with `tradingagents-in`. The program must run on Bun, not Node: NSE's website leaves Node's requests unanswered.

Checks, all of which pass at the commit this file was written at:

```sh
node_modules/.bin/bun test tests           # 61 tests
npx tsc -p tsconfig.json --noEmit          # type check
npx biome check src tests scripts          # style
```

## 3. Where things are kept

Everything the program writes is under `~/.tauric/tradingagents` (set `TRADINGAGENTS_HOME` to move it):

| Path | What |
| --- | --- |
| `paper/account.jsonl` | the paper account: every order, fill and charge, appended |
| `upstox.token` | your Upstox access token, if you use one |
| `ticks/<day>.jsonl` | ticks recorded by `intraday live` |
| `cache/` | prices and past contracts already read, so a second run asks for less |

The labs write to `~/.cache/ta-lab`. None of this is in the repository: you start with a fresh paper account of
₹10,00,000.

## 4. The Upstox token (optional)

Without it you still have option chains, plans, tests on past expiries and paper trading, all from NSE. With it you
also get the live screens, the intraday run and one-minute prices of expired option contracts for the options lab.

1. Create an app in Upstox's developer console and generate an access token for it.
2. Save the token, alone on one line, to `~/.tauric/tradingagents/upstox.token` and run `chmod 600` on it.
3. Test it: `node_modules/.bin/bun scripts/upstox-test.ts` (it reads only, and never prints the token).

Use your own token. Never commit it or paste it into a chat: `.gitignore` already refuses `*.token` and
`token.txt`. Upstox's terms allow its data for your own use, not for showing to others. Its limit is 2,000
requests per half hour.

## 5. Options: how to

```sh
tradingagents-in options chain NIFTY                  # prices, implied volatility, open interest
tradingagents-in options strategies                   # what each ready-made strategy is for
tradingagents-in options plan NIFTY iron-condor       # legs, cost, most gain and loss, breakevens
tradingagents-in options test NIFTY iron-condor       # the past year's expiries (months=12 days=7)
tradingagents-in options test NIFTY all               # every strategy side by side
tradingagents-in options vrp NIFTY months=36          # what options priced in against what happened
tradingagents-in options auto NIFTY                   # the strategy the chooser picks now, with its plan
tradingagents-in options replay NIFTY                 # the past year replayed day by day with the chooser
tradingagents-in options scan                         # the chooser over the indices and 18 share options
tradingagents-in options trade NIFTY iron-condor lots=1   # place it in the paper account
tradingagents-in options manage                       # where each position stands against its closing levels
tradingagents-in options close NIFTY                  # close all paper options on NIFTY
tradingagents-in options watch NIFTY                  # live screen (needs the Upstox token)
tradingagents-in paper                                # the account: value, holdings, limits
tradingagents-in paper buy NIFTY-29DEC26-25500-CE 1   # one option of your choosing, in lots
```

The paper account's rules for options: an option is sold only when another covers it (spreads, not naked
selling); the whole worst case of what is sold is set aside in cash; all options together may risk at most 10% of
the account.

## 6. The options lab: many strategies at once

```sh
node_modules/.bin/bun scripts/lab-options-data.ts NIFTY   # one-minute prices of expired contracts (about 2 hours, needs Upstox)
node_modules/.bin/bun scripts/lab-options.ts NIFTY        # 5,940 variants on them; add 325 as a second word for five lots
```

The report goes to `~/.cache/ta-lab/options/report-NIFTY.txt`. The data step can be stopped and started again: an
expiry already read is passed over. For SENSEX: `lab-options-data.ts SENSEX step=500`, then `lab-options.ts SENSEX 20`.

## 7. The watcher and the screens

```sh
tradingagents-in live portfolio noopen every=5   # trades the paper account until stopped; closes options at their levels
tradingagents-in intraday live shares=40         # intraday tactics on the tick feed (virtual, its own book)
tradingagents-in intraday watch                  # that session as a live screen, in a second window
```

`live` without `noopen` also opens option positions by itself once a day; `live nooptions` leaves options alone.

## 8. When something fails

- **NSE answers 403 or nothing:** it blocks an address after fast bulk requests. Wait some minutes; the program
  already asks slowly and one at a time. Do not run several scans at once.
- **"there is no valid Upstox access token":** the token file is missing, malformed or the token has run out.
- **The feed goes quiet:** the program replaces a silent connection after 30 seconds by itself and says so.
- **Prices look late:** NSE and Yahoo are public websites, not contracted feeds. The source that answered is named.
