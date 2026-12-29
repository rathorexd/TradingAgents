# Paper trading

The full walk-through, with swing rules, options and the live watcher, is in the [trading guide](trading-guide.md).

An account with virtual money that trades NSE and BSE shares at real prices. No order in it can reach a real broker.

```sh
tradingagents paper start 1000000                               # open with ₹10 lakh
tradingagents paper buy RELIANCE 10                             # at the market
tradingagents paper buy INFY 20 limit=1090 stop=1040 target=1200
tradingagents paper protect RELIANCE stop=1152 target=1400      # for shares held
tradingagents paper sell RELIANCE 5
tradingagents paper cancel P3
tradingagents paper                                             # the account
tradingagents paper trades                                      # every trade, with its reason
tradingagents paper exit RELIANCE                               # sell all of it now
tradingagents paper buy NIFTY-29DEC26-25500-CE 1                # an option, in lots
tradingagents paper limits position=25 daily-loss=3 options=10 orders=20
tradingagents paper reset --yes                                 # start over; the old record is kept beside
```

In a session, ask for it: "paper buy 10 RELIANCE with a stop at 1152", "how is my paper account doing?". The agent
places paper orders only when you ask, within the limits, which only you can change.

## How orders fill

- Shares are for delivery only: buy with the cash there is, sell what is held. No short selling, intraday margin or futures.
- Options are named like `NIFTY-29DEC26-25500-CE` and traded in lots. One can be sold only when another covers it; the
  worst case of what is sold is set aside in cash. They fill at the bid or ask, and settle in cash at expiry.
- A market order fills at the latest price while the market is open, and at the next open otherwise, 0.05% worse than
  the price shown.
- A limit order fills once the price passes the limit; a price that only touches it does not count. It lasts the day,
  or until cancelled with `gtc`.
- A stop sells at its trigger, or at the open when the price gaps past it. A stop and a target cancel each other; when
  both were reached within the same 15 minutes, the stop is taken.
- Nothing runs in the background. Each use replays the 15-minute prices since the last one (hourly after 55 days), so
  orders fill as they would have. Yahoo's prices can be late, so a very recent fill may show up at the next look.
- Charges are Zerodha's for delivery, as listed on 23 December 2026: STT, exchange and SEBI fees, stamp duty, GST and
  the depository's ₹15.34 for each share sold on a day. Income tax is not counted.
- Dividends, splits and bonuses are applied on their ex-date from NSE's list. Rights and demergers are only pointed out.

## What it does not tell you

Real orders wait in a queue, fill in parts, and move the price of thinly traded shares; here every order fills whole.
Expect real results to be somewhat worse, most of all in small companies.

## Why not Kite

Zerodha has no usable paper trading: its documented sandbox is a shared demo that its support says API users cannot
use, and it restricts paper trading on Kite Connect's live data. So prices here come from NSE and Yahoo, never from Kite.

The account is a list of events in `paper/account.jsonl` of the data directory (`~/.tauric/tradingagents`).
