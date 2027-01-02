# Trading guide: paper trading, swing rules, options and the live watcher

Everything here trades **virtual money at real NSE prices**. Nothing in this guide can place a real order.
In WSL the program is `tradingagents-in`; the examples use that name.

## The five commands

| Command   | What it is for                                                                 |
| --------- | ------------------------------------------------------------------------------ |
| `paper`   | The account: buy, sell, stops and targets, trades, limits                      |
| `stocks`  | Your own list of shares: add, remove, block                                    |
| `swing`   | Swing rules: what they are, today's signals, backtests, follow one on paper    |
| `options` | Option chains and ready-made strategies: plan, test on the past, trade on paper |
| `live`    | A watcher that runs the swing rules on the paper account until you stop it      |

Each prints its own help: `tradingagents-in swing help`. You can also ask for any of it in a chat session
("scan for swing signals", "plan an iron condor on NIFTY", "how is my paper account doing?").

## A first day

```sh
tradingagents-in paper start 1000000        # ₹10 lakh of virtual money
tradingagents-in stocks add IRCTC           # optional: shares of your own beside the index's
tradingagents-in swing backtest breakout    # see what a rule did before trusting it
tradingagents-in live                       # leave this running in its own terminal; Ctrl-C stops it
```

In another terminal, at any time:

```sh
tradingagents-in paper                      # value, holdings, open orders
tradingagents-in paper trades               # every trade with its reason
```

### Honest tests: `compare`, `walk`, and the list `top200`

- `swing compare [list] [years]` runs every rule on the same shares and prints, beside each result, its Sharpe ratio,
  the chance that it is truly above zero, and the chance that it is **not luck** given how many rules were tried
  (the deflated Sharpe ratio). Under about 90% a result should not be relied on.
- `swing walk [list] [years]` chooses the rules as the watcher does, but only from the three years before each
  year, and then trades them in that year: what choosing by a backtest was worth on prices the choice had not seen.
- The list `top200` is rebuilt each month from the 200 shares that traded most over the half year before, among all
  listed shares. Unlike `nifty200` it does not know which shares later did well. (Shares since delisted are still
  missing from it.) Backtests may now cover up to 15 years; daily prices are kept in `cache/daily` for the day.

Ten years to 28 Dec 2026:

| | nifty200 (today's members) | top200 (as it stood) |
| --- | --- | --- |
| The list, just held | +21.9% a year | +16.3% a year |
| breakout | +20.8%, not luck 97% | +12.8%, not luck 64% |
| high52 | +18.0%, 96% | +11.2%, 60% |
| momentum | +15.6%, 86% | +13.0%, 62% |
| trend | +10.7%, 77% | +6.8%, 30% |
| Walk-forward, rules chosen on the 3 years before | +9.8% a year | +2.7% a year |
| NIFTY 50 | +12.2% (walk years: +10.7%) | the same |

On the honest list no rule clears the 90% bar, none beats holding the list, and choosing rules by their backtest
(as the watcher does) made less than a NIFTY 50 index fund. The rules' one real merit is a smaller fall than the list's.

### Rules beside whole-portfolio systems: `swing systems`

`swing systems [list] [years]` runs every rule (now also `reversion`: 2 standard deviations below the 20-day mean
in an uptrend, and `expansion`: a day of twice the usual range closing up near its high) beside three systems:
**rotation** (regime-switching momentum: the 20 strongest members each month, cash when the NIFTY 50 is below its
200-day average or its volatility is over 25%), **pairs** (statistical arbitrage on cointegrated pairs, needing
futures to sell short, so test-only) and **bayes** (each month the money goes to the strategies whose results so
far, shrunk toward zero, are positive). Ten years to 28 Dec 2026 on `top200`: momentum +14.0% a year, rotation
+14.6%, breakout +12.5%, high52 +10.2%, bayes +6.7%, pairs -1.4%, reversion -5.8%; the list held +16.3%, the
NIFTY 50 +12.2%. None reaches 50% on "not luck".

### Candles, then technicals, then fundamentals

A purchase passes three sieves, in this order, and then the research agents:

1. **Candlestick patterns** (optional). `swing chart VBL` draws a share's daily candles in the terminal with its
   50- and 200-day averages, marks bullish (▲) and bearish (▼) patterns and the sessions a rule said to buy (B).
   The patterns read are hammer, bullish engulfing, piercing line, morning star, strong close, inside-bar breakout,
   and on the bearish side shooting star, bearish engulfing, dark cloud cover, evening star, long upper wick.
   Add `+candles` to a rule (`breakout+candles`) to buy only when one of the last three sessions made a bullish
   pattern and the signal's session made no bearish one; `+nobear` only drops bearish sessions. `live candles`
   (or `live nobear`) puts the filter on every rule the watcher follows.
2. **Technicals**: the rule itself (trend, new high, volume and so on).
3. **Fundamentals** (on in the watcher and shown by `swing scan`): the company must make a profit, earn at least
   10% on equity, owe no more than twice its equity (lenders excepted), and not have sales and profit both falling
   by over 15%. These are today's figures from Yahoo; they cannot be had as they stood in the past, so this sieve is
   **not in any backtest**. `live nofundamentals` turns it off.

On the NIFTY 200 over five years the candle filter did not help reliably (a year / deepest fall / profit factor):

| Rule | plain | +candles | +nobear |
| --- | --- | --- | --- |
| breakout | +21.5% / -20.2% / 2.05 | +22.5% / -19.6% / 2.18 | +18.4% / -20.8% / 1.84 |
| high52 | +22.2% / -16.3% / 2.59 | +20.7% / -16.2% / 2.06 | +23.5% / -16.5% / 2.92 |
| trend | +10.9% / -18.5% / 1.55 | +8.7% / -17.2% / 1.67 | +11.4% / -14.7% / 1.62 |
| momentum | +16.9% / -17.1% / 1.84 | +15.4% / -17.2% / 1.85 | +16.4% / -18.7% / 1.78 |

No filter wins on every rule, and the differences are small enough to be chance: which is why it is off unless asked for.

## 1. The paper account

- Shares are bought for delivery and sold when held. No short selling of shares, no intraday margin, no futures.
- `paper buy RELIANCE 10` trades at the market; add `limit=1220` for a limit order, `stop=1150 target=1400` to
  attach a stop and a target (when one fills, the other is cancelled).
- `paper protect RELIANCE stop=1152` sets a stop for shares already held. `paper exit RELIANCE` sells all of it now.
- When the market is closed, a market order waits for the next open.
- Charges are Zerodha's as listed on 23 December 2026 (delivery and options), and every market order fills a little
  worse than the price shown. Dividends, splits and bonuses are applied.
- Limits protect the account: 25% at most in one share, 10% at most at risk in options, no new positions after a 3%
  loss in a day, 20 orders a day. Only you change them: `paper limits position=20 options=5`. The agents cannot.
- The account is a list of events in `~/.tauric/tradingagents/paper/account.jsonl`. `paper reset --yes` puts it aside
  and starts again.

Prices come from NSE's website and Yahoo, never from Kite: Zerodha restricts paper trading on Kite's live data, and its
own sandbox is not open to API users.

NSE also runs two servers of its own, which the program reads directly (no key needed):

- **Live quotes** (`mcp.nseindia.in/cmmkt`), refreshed by NSE each minute. The paper account asks it first for a
  share's price and uses the answer when it is under five minutes old; otherwise NSE's website and Yahoo as before.
  `TRADINGAGENTS_NSE_MCP=off` turns it off.
- **Official daily prices** from the bhavcopy (`mcp.nseindia.in/bhavcopy/cm`), adjusted for splits and bonuses by
  NSE's own factors. The swing rules use them in place of Yahoo's only when you set `TRADINGAGENTS_NSE_DAILY=on`,
  and not for the list `all`. They are off unless asked for because a list of 200 shares over five years is about
  4,000 requests the first time: NSE refuses an address that asks quickly (its website too, for a while), so the
  program asks one at a time, about three a second, and keeps what it read in `cache/nse-daily` so that later runs
  ask only for the days since. After a refusal it asks nothing for half an hour and falls back to Yahoo.

## 2. Your own shares

```sh
tradingagents-in stocks add IRCTC ETERNAL   # the rules also look at these
tradingagents-in stocks block ADANIENT      # the rules never buy these
tradingagents-in stocks remove IRCTC        # take one off either list
tradingagents-in stocks                     # show both lists
```

The rules look at an index's shares (`nifty50`, `nifty100`, `nifty200`; `nifty100` unless you say) plus those you
added, minus those you blocked. The list `mine` means your own shares only: `swing scan mine`, `live mine`.
The list `all` is every share NSE lists in its main series (about 2,450). Among them a rule buys only a share priced
at ₹20 or more that traded ₹5 crore a day on average over the last 20 sessions, so that a paper order could really
fill. Reading them all takes about two minutes for a scan and four for a backtest.

## 3. Swing rules

Seven rules, all on daily prices. A signal appears at a close and is bought at the next open.

- **breakout**: an uptrending share closes above its 50-day high on heavy volume. Sold when it closes below its
  20-day low. Held for weeks to months.
- **pullback**: a sharp two-day dip in an uptrending share. Sold on the bounce or after 10 sessions.
- **trend**: the 20-day average crosses above the 50-day one in an uptrend. Sold when the share closes below the
  50-day average.
- **high52**: an uptrending share closes above its highest price of a year on heavy volume. Sold when it closes
  below its 50-day average.
- **momentum**: a share up 30% or more in six months dips to its 20-day average and closes back above it. Sold when
  it closes below its 50-day average.
- **squeeze**: a quiet share (narrowest Bollinger bands in six months) closes above its upper band. Sold when it
  closes below its 20-day average.
- **gap**: a share opens 4% or more up on three times its usual volume and closes near the day's high. Stop at the
  day's low; sold when it closes below its 20-day average.

For all seven: nothing is bought while the NIFTY 50 is below its 200-day average; each trade risks 1% of the account
between entry and stop; at most 20% of the account in one share and 8 positions at once.

```sh
tradingagents-in swing rules
tradingagents-in swing scan                 # today's signals, with stop and size
tradingagents-in swing backtest trend nifty200 5
tradingagents-in swing follow breakout      # place its sales and purchases in the paper account
```

### What the backtests said (24 December 2026, NIFTY 100, five years, with charges)

| Rule     | A year  | Deepest fall | Same shares simply held |
| -------- | ------- | ------------ | ----------------------- |
| breakout | +18.2%  | -21.1%       | +25.0% a year, -20.0%   |
| trend    | +13.4%  | -11.7%       | +25.0% a year, -20.0%   |
| pullback | -1.4%   | -20.0%       | +25.0% a year, -20.0%   |
| high52   | +17.4%  | -16.3%       | +25.1% a year, -20.0%   |
| momentum | +7.6%   | -22.5%       | +25.1% a year, -20.0%   |
| squeeze  | -2.1%   | -28.0%       | +25.1% a year, -20.0%   |
| gap      | -0.2%   | -9.0%        | +25.1% a year, -20.0%   |

On the NIFTY 200, high52 made +22.0% a year (deepest fall -16.3%) and momentum +16.8% (-17.0%).

Read this plainly: **none of the rules beat simply holding the same shares.** Breakout and trend made money and
were out of the market in bad stretches (trend fell about half as far), and pullback lost money after charges. The
"same shares held" figure is flattered, because today's index members are the past winners; the rules are
flattered by that too. The rules were not tuned to look good: their numbers are the textbook ones. Run the
backtests again yourself; results move as prices do.

## 4. Options

Index options (NIFTY, BANKNIFTY) and stock options on NSE are European and settle in cash. One lot of NIFTY is 65
units, so a premium of ₹100 costs ₹6,500.

```sh
tradingagents-in options chain NIFTY                    # prices, implied volatility, open interest
tradingagents-in options strategies                     # the ready-made strategies
tradingagents-in options plan NIFTY iron-condor         # legs, cost, most it can lose and make, breakevens
tradingagents-in options test NIFTY iron-condor         # what it made over the past year's expiries
tradingagents-in options trade NIFTY iron-condor lots=1 # place it in the paper account
tradingagents-in options close NIFTY                    # close every paper option on NIFTY
tradingagents-in options watch NIFTY                    # a live screen: the paper options leg by leg and a chain, tick by tick
tradingagents-in options tactics                        # the tactics run on live ticks
tradingagents-in options live NIFTY                     # those tactics on the live tick feed until the close (virtual, their own account)
tradingagents-in options live NIFTY replay=2026-12-31   # a recorded day's ticks through the tactics again
tradingagents-in intraday chart NIFTY minutes=5         # today's candles as a live chart: a share, an index or an option
tradingagents-in paper buy NIFTY-29DEC26-25500-CE 1     # one option of your choosing, in lots
```

The strategies: `long-call`, `long-put`, `bull-call-spread`, `bear-put-spread`, `bull-put-spread`,
`bear-call-spread`, `iron-condor`, `long-straddle`, `long-strangle`, `iron-butterfly`, `wide-condor`. `options test NIFTY all`
tests every one and lists them best first.

`options auto NIFTY` chooses the strategy for the market as it is: by the trend (price against its 20- and 50-day
averages) and by whether options are cheap or dear against how much the market has really moved. Add `trade` to place
it on paper. `options replay NIFTY` replays the past year as if live: the choice made on each entry day from what was
known then, the position followed day by day, closed at half its most gain, at half its most loss, or at expiry. Each has a limit to what it can lose, and `plan` states it in
rupees before you trade.

`options scan` runs the same chooser over NIFTY, BANKNIFTY and the eighteen shares whose options trade most (or over
the names you give: `options scan RELIANCE TCS SBIN`), and lists for each the trend, how dear its options are against
its real moves, the strategy chosen and what one lot can make and lose. It asks NSE slowly, one underlying at a time,
so it takes about a minute. A share's lot is large: check that the most loss fits before placing one.

**Closing by itself.** The watcher (`live`) checks the account's option positions at every look while the market is
open, and closes one when it has made half of the most it can make, or lost half of the most it can lose: the same
rule the replay was tested with. A position whose loss has no limit, or with a leg that has no price now, is left
alone. `live nooptions` turns this and the opening below off; `options manage` does one such check by hand and shows where each position
stands against its two levels.

**Opening by itself.** Once a day, between 09:30 and 15:00, the watcher runs the scan and opens on paper the picks
furthest from a fair price: options clearly dear against the real moves (it sells premium, loss limited) or clearly
cheap (it buys). Its limits: 2 new positions a day, 4 underlyings held at most, none on an underlying that already
has options, each risking at most 1.5% of the account, and the account's own 10% limit on options. Each is planned
again on the prices of the moment before it is placed. `options open` does the same once by hand. Only NIFTY's
weekly choices were replayed over a year; the share picks follow the same chooser but were not tested that way.

**Is selling premium worth it? `options vrp NIFTY`.** It measures the volatility risk premium over past expiries:
what the at-the-money options priced in against what the market then did, how well a forecast made beforehand
(an exponentially weighted one) saw it coming, and what an iron butterfly of one lot earned after costs. Over 130
weekly NIFTY expiries from December 2023 to December 2026: options priced in 12.8% a year and the market moved at
10.8%, so the premium is real (positive before 90 of 130). But selling it every week made only ₹83,418 in three
years with a deepest fall of ₹99,769, and the chance that this is skill is 59%. Selling only when options were dear
against the forecast, which is what the chooser does, LOST ₹55,691 over 47 trades; the other 83 made ₹1,39,109.
Options are dear when the market expects something, and it was usually right. Exits at half the premium made
results worse, not better. `live noopen` stops the watcher opening new option positions while it still closes
those held. Past contracts are kept in `cache/contracts`, so a second run asks NSE for nothing.

Rules of the paper account for options:

- An option can be **sold only when another option covers it** (a spread). Selling one alone can lose without limit,
  and the account refuses it.
- For options sold, the whole of the worst case is set aside in cash. A real broker asks for margin by its own
  formula, usually more for spreads than this, so real capital needs differ.
- All options together may put at most 10% of the account at risk.
- At expiry, options settle in cash at the exchange's final price. Close a spread with `options close`, which buys
  back what was sold first.

### What the tests said (24 December 2026, NIFTY weekly, one lot, opened 7 days before expiry, 48 trades)

| Strategy        | Result after charges | Gained / lost | Worst trade |
| --------------- | -------------------- | ------------- | ----------- |
| iron-condor     | +₹18,490             | 33 / 15       | -₹16,715    |
| bull-put-spread | -₹58,281             | 33 / 15       | -₹23,051    |
| long-straddle   | -₹1,41,549           | 22 / 26       | -₹26,782    |

The iron condor's gain is small against the ₹20,674 at risk in each trade (about 2% of it), and 48 trades are too
few to tell luck from an edge. Strategies that collect premium win often and lose big; those that buy options lose
often to time. These tests use closing prices and hold to expiry, with no early exit.

## 5. The live watcher

```sh
tradingagents-in live                    # chooses rules by their backtests, reviews purchases with the research agents
tradingagents-in live breakout trend     # follow the rules you name
tradingagents-in live mine every=30      # your own shares only, looking every 30 seconds
tradingagents-in live noresearch         # no questions to the research agents
```

What it does while it runs:

1. Opens a paper account with ₹10 lakh if there is none.
2. Unless you name rules, backtests all three and follows those that made money with at least ₹1.50 gained for each
   rupee lost. It prints the figures it chose by.
3. While the market is open (09:15 to 15:30 India time) it looks every minute: stops and targets act on the price
   of that moment, waiting orders fill, and a line is printed whenever something changes.
4. After the close it sells what the rules say to sell and buys their new signals, sized by the stop. Those orders
   fill at the next open.
   If you start it while the market is open and the last close's signals were not followed yet, it acts on them at
   once, at the price of that moment. It leaves out a share that is already more than 3% above its signal's close
   or at its stop.
5. Before each purchase it asks the research agents to check for results due soon, bad news and the market's
   direction, and skips the share when they say so. Each check is one question to your model (the one you set up
   with `key`), at most 6 a day. If the agents cannot be reached it buys by the rules alone and says so.

It trades only while it is running. If you stop it, nothing is lost: the next `paper` or `live` replays the prices
since and fills what would have filled. Options are not traded by the watcher; place them yourself with `options`.

## 6. The monthly portfolio (what the overnight lab chose)

```sh
tradingagents-in swing portfolio          # what it would hold now, and in what parts
tradingagents-in swing portfolio trade    # bring the paper account to it
tradingagents-in live portfolio nooptions # the watcher does that by itself: at start, then on each month's first session
```

**What it is.** Once a month, from the 200 most traded shares of that month, it holds those that rose most over
the last year (leaving out the last month) *and* moved most calmly, and goes to cash when the NIFTY 50 is below
its 200-day average. It is not one setting but 72 near neighbours of that idea held in equal parts (10, 20 or 30
shares; with or without each share above its own 200-day average; equal or volatility-weighted parts; with or
without a 15% volatility ceiling), so that no single lucky setting carries it. Parts under 1% of the account are
left in cash.

**How it was chosen.** `scripts/lab-data.ts` and `scripts/lab.ts` ran 720 configurations over 2011 to 2026 on
the shares that were among the 200 most traded *at the time*. The choice was then tested the honest way: for each
year, pick from the years before it only, trade the year, and count only those years.

| From 2019, never seen by the choice            | a year | deepest fall | Sharpe |
| ---------------------------------------------- | ------ | ------------ | ------ |
| Best tenth over all earlier years (this one)   | +15.2% | −24.9%       | 1.17   |
| Best single setting of the last 5 years        | +10.4% | −33.1%       | 0.73   |
| The 200 shares simply held in equal parts      | +17.0% | −41.1%       | 0.89   |
| NIFTY 50                                       | +11.5% | −38.4%       | 0.72   |

Read that plainly: it did **not** earn more than simply holding the 200 shares. What it did was earn nearly as
much with a much smaller fall. Choosing one "best" setting from recent years did worse than the NIFTY 50; that
is what over-tuning looks like, and why the wide set is used. With costs doubled the whole-period figure falls by
about 1.8% a year; rebalancing mid-month instead of at the month's start costs 3 to 4% a year and deepens the
fall, so keep it to the first sessions of the month.

**What flatters these numbers.** Shares that were delisted are missing from the price source; fills are assumed at
the open with 0.22% cost; taxes on short-term gains are not counted; and 2011 to 2026 was mostly a rising market.
The full report is in `~/.tauric/tradingagents/paper/portfolio-report.txt`; the configurations in
`paper/portfolio.json` (delete it to go back to those built in). Run the lab again every few months:
`bun scripts/lab-data.ts && bun scripts/lab.ts`.

## 7. Upstox: live prices, the tick feed and intraday tactics

```sh
tradingagents-in upstox                    # whether the token works
tradingagents-in upstox token              # save the access token now on the clipboard (never shown)
tradingagents-in upstox feed RELIANCE SBIN # ticks as they come, for 20 seconds
tradingagents-in intraday tactics          # the five intraday tactics
tradingagents-in intraday test shares=40 months=6   # all of them on past one-minute candles
tradingagents-in intraday live             # the same tactics on the live tick feed until the close
tradingagents-in intraday watch                     # the session as a live screen, in a second window (sort=move, sort=ticks)
tradingagents-in intraday replay 2026-12-30         # a recorded day's ticks through them again
```

**What Upstox is used for.** Reading only: prices of the moment, option quotes with bid and ask, one-minute
candles back to 2022 and the tick feed. No order is sent through it. The token lives in
`~/.tauric/tradingagents/upstox.token`; with it there, the paper account, the watcher and the option desk take
their prices from Upstox (40 to 80 ms, every holding in one request) and fall back to NSE and Yahoo when it does not
answer. The watcher may then look as often as every 3 seconds (`live portfolio noopen every=5`).
`TRADINGAGENTS_UPSTOX=off` turns it off. Upstox's usage policy allows its data for your own paper trading; it does
not allow showing that data to other people.

**The tick feed** is one socket on which every trade and best bid and ask arrives as it happens (Market Data Feed
V3, read in `src/data/india/upstox-feed.ts`). `intraday live` subscribes the 40 most traded shares that have
options, builds minutes out of the ticks, and lets each tactic trade virtual money in an account of its own: it
enters at the ask (or the bid when selling short) of the tick after a signal, leaves at its stop, its target or
15:20, and pays an intraday trade's charges. It is apart from the ₹10 lakh paper account. Every tick is written
to `~/.tauric/tradingagents/ticks/<day>.jsonl`, so that `intraday replay` can run the day again, and the day's
trades to `intraday/<day>.json`. Started outside market hours it waits for the next open.

**The tactics** (figures fixed beforehand, not tuned): `orb` opening range breakout, `vwap-pullback`,
`vwap-revert`, `gap-fade`, `last-half`. Each risks 0.25% of ₹10 lakh a trade, at most ₹2 lakh a position and
5 positions at once.

**What the past says** (40 shares, 126 sessions to 29 December 2026, one-minute candles, after charges):

| tactic        | trades | won | net         | charges alone |
| ------------- | ------ | --- | ----------- | ------------- |
| orb           | 1,021  | 38% | −₹1,46,697  | ₹1,19,639     |
| vwap-pullback | 2,052  | 34% | −₹4,16,129  | ₹2,40,605     |
| vwap-revert   | 562    | 22% | −₹1,95,448  | ₹65,887       |
| gap-fade      | 31     | 58% | −₹95        | ₹3,466        |
| last-half     | 634    | 28% | −₹1,65,422  | ₹74,435       |

None made money. The opening range breakout was about level before charges and slippage, which then took all of
it; the others lost before costs too. That is the usual finding for simple intraday rules on liquid shares, and
the reason these run on virtual money only. A minute-candle test is also not a tick test: within a minute the
stop is assumed to be met before the target. The live run and its recorded ticks are the real test, and a few
days of them prove nothing either way.

## 8. The labs: what a night of testing said (30 December 2026)

Three scripts test many variants of a kind of trading at once and then ask the only question that matters: does
what looked best in the earlier part of the data still make money in the part it never saw?

```sh
bun scripts/lab-options-data.ts NIFTY   # one-minute prices of expired option contracts from Upstox (about 2 hours)
bun scripts/lab-options.ts NIFTY        # 5,940 option strategies on them; add 325 for five lots
bun scripts/lab-swing.ts                # 432 swing rules on 15 years of daily prices (needs scripts/lab-data.ts)
bun scripts/lab-intraday.ts             # 144 intraday tactics on a year of one-minute candles
```

Reports are written to `~/.cache/ta-lab` (`options/report-NIFTY.txt`, `report-swing.txt`, `report-intraday.txt`).

### Options: 5,940 strategies on NIFTY weekly options

**The data.** Upstox keeps the one-minute prices of expired contracts. The lab reads every NIFTY weekly expiry from
October 2024 to December 2026 (116 expiries, 555 sessions), the strikes within 4% of the index, and follows each
trade minute by minute: entry at the price of that minute less half a spread (0.5% of the premium, five paise at
least), the stop and target checked every minute, ₹20 brokerage an order and all statutory charges. Strikes are
set by the at-the-money straddle's price (the move the market expects), so "1x" is one expected move away.

**The families.**

| family    | what it is                                                                 | variants |
| --------- | -------------------------------------------------------------------------- | -------- |
| condor    | iron condor / iron butterfly: premium sold both sides, wings bought         | 1,728    |
| naked     | straddle or strangle sold for the day with a stop on each leg (needs margin; the paper account refuses it) | 360 |
| credit    | bull put or bear call spread, the side chosen by a direction signal         | 1,296    |
| debit     | an option or a debit spread bought in a direction (trend, first half hour, opening range) | 1,080 |
| longvol   | straddle or strangle bought for a large move                                | 300      |

Each is varied by the days before expiry (0 to 4), the time of entry, holding for the day or to expiry, the profit
target, the stop, and whether options were dear or cheap against a forecast of the market's moves.

**What it found (one lot of 65).**

- Of 4,764 variants with at least 25 trades, **769 (16%) made money** over the 27 months. At five lots, where the
  flat brokerage weighs less, 1,312 (28%).
- The average variant of *every* family lost: condor −₹25,462, uncovered selling −₹9,487, credit spreads −₹14,564,
  options bought −₹25,696, straddles bought −₹40,971. The loss a trade (₹140 to ₹280) is about what a trade costs
  in charges and spread: before costs the average strategy made nothing, after costs it loses. NIFTY weekly options
  are priced about right.
- **Choosing by the past did not work.** Each quarter from October 2025 was traded with what had done best before
  it: the best loss-limited variant then lost ₹6,382 over 50 trades; the twenty best together lost ₹21,076 a lot.
  No family's choice was reliably positive.
- Variants that did well before October 2025 and after it were few. The steadiest pocket on NIFTY: a credit
  spread sold on the first session after the previous expiry and held to expiry, on the side *against* the last
  day's move (+₹531 a trade a lot on average, 20 of its 24 variants positive in both halves). **The same pocket
  on SENSEX lost** (−₹383 a trade, 1 of 24 positive in both halves), and SENSEX's own best pocket lost on NIFTY.
  They were chance.
- Stops and profit targets did not help on average; holding to expiry was less bad than closing the same day
  (fewer trades, fewer charges); selling "when options are dear" was no better than selling always.

**The same test on SENSEX** (116 weekly expiries, one lot of 20, strikes 500 apart) agrees: 725 of 4,764 variants
(15%) made money, every family's average lost, and what was chosen from the past lost ₹24,086 (the best) and
₹18,999 (the twenty best) afterwards.

**What this means for the paper account.** The option positions the watcher opens are small and loss-limited, and
that stays right: this test gives no reason to trade options larger or more often. The test covers 27 months of
one index in a mostly calm market; calendar spreads and stock options were not tested.

### The live option tactics on the past (31 December 2026)

`bun scripts/lab-options-tactics.ts NIFTY` runs the six tactics of `options live` through the same code over the
552 sessions of 117 weekly expiries (October 2024 to December 2026), one lot of 65, strikes 100 apart, each
minute's close less and plus half a spread as bid and ask. **All six lost, in both halves of the period:**

| tactic           | trades | won | net after charges | a trade | before charges |
| ---------------- | ------ | --- | ----------------- | ------- | -------------- |
| momentum-debit   | 1,470  | 34% | −₹3,53,035        | −₹240   | −₹1,70,754     |
| fade-credit      | 508    | 43% | −₹53,266          | −₹105   | −₹427          |
| range-condor     | 1,523  | 17% | −₹3,46,059        | −₹227   | −₹48,414       |
| squeeze-straddle | 1,616  | 23% | −₹4,38,107        | −₹271   | −₹2,50,816     |
| breakout-long    | 1,246  | 37% | −₹1,75,839        | −₹141   | −₹94,509       |
| iv-spike-fly     | 494    | 61% | −₹1,46,686        | −₹297   | −₹42,780       |

Charges are about ₹130 a trade at one lot, and the spread is paid on top: only fading a stretched move came out
near nothing before charges. Their thresholds were first guesses and were not tuned; the options lab above already
tuned thousands of such variants and found that what was chosen from the past did not hold.

### Swing: 432 short-horizon rules on shares

Fifteen years of daily prices, the 200 most traded shares as they stood each month, decisions on the close and
trades at the next open, 0.22% a side. Out of sample from 2016 (each year chosen from the five before it):

| 2016 to 2026, never seen by the choice              | a year | deepest fall | Sharpe |
| --------------------------------------------------- | ------ | ------------ | ------ |
| The ten best rules of the years before, together    | +12.4% | −28.4%       | 0.90   |
| The best single rule                                | +7.7%  | −35.4%       | 0.56   |
| The 200 shares held in equal parts                  | +14.8% | −48.3%       | 0.82   |
| NIFTY 50                                            | +11.4% | −38.4%       | 0.75   |

By family (the average of its rules, 2016 to 2026): breakouts to a new high +13.4% a year (Sharpe 0.77); a weekly
rotation into the strongest +14.4% (0.66, with falls of 57%); trend by moving-average crossings +4.8%; pullbacks in
strong shares +2.6%; **buying sharp dips −7.0%; the two-day RSI rule −4.0%**. Buying what just fell, the staple of
short-term trading books, lost money on Indian shares once costs are paid.

None of these beat the monthly portfolio of section 6 (+15.2% a year with a 24.9% fall, Sharpe 1.17, from 2019).
Trading shares more often than monthly added costs and no return. The monthly portfolio stays the share strategy.

### Intraday: 144 tactics on 40 shares

A year of one-minute candles (247 sessions to 29 December 2026), each tactic with ₹10 lakh risking 0.25% a trade:

- **2 of 144 made money after charges; 38 did before charges.** The two (entering in the direction of a share that
  is 1.5% or 3% away from its day's average price) made ₹82,211 and ₹29,031 in the year, too little against their
  swings to tell from luck.
- Following the move beats fading it everywhere: faded variants lost ₹1.8 to ₹3 lakh *before* charges. Intraday
  momentum is real but small: about ₹47,000 to ₹94,000 a year before charges on the best families, against
  ₹1.3 lakh of charges for the 1,200 trades it takes.
- Choosing on the first eight months and trading the last four: the two that stayed positive are the same two.

Intraday trading of shares with simple rules does not pay its charges. The live tick run stays on virtual money.

## What paper trading does not tell you

- Real orders wait in a queue, fill in parts and move the price of thinly traded shares. Here every order fills
  whole. Expect real results to be somewhat worse, most of all in small companies and far-out options.
- Prices come from public websites that can be late or fail. The watcher then says so and tries again.
- A backtest is the past. Use the paper account for some weeks before thinking of real money.
