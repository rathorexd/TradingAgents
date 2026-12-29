# Indian markets

The home market is India. `TRADINGAGENTS_MARKET=us` gives the original US setup back.

## Naming securities

| You write                         | It means                         |
| --------------------------------- | -------------------------------- |
| `RELIANCE`, `NSE:RELIANCE`, `M&M` | the NSE listing                  |
| `BSE:RELIANCE`, `RELIANCE.BO`     | the BSE listing                  |
| `NIFTY`, `BANKNIFTY`, `SENSEX`    | the index                        |
| `XNAS:AAPL`                       | a US listing, always with its venue |
| `fx:USDINR`, `future:XCEC:GC`     | the rupee, commodities           |

## Where the data comes from

Each tool asks its sources in this order, and says which one answered.

| Tool                                 | Sources                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `quote`                              | NSE, Kite (when signed in), Yahoo                                        |
| `price_history`, `technicals`        | Yahoo, then Kite for prices; NSE fills days Yahoo lacks in its indices   |
| `statements`                         | the results companies file with NSE (XBRL)                               |
| `filings`, `news` by company         | NSE announcements; news adds Google News                                 |
| `news`                               | The Economic Times, Mint, RBI, Google News (India and world)             |
| `profile`, `estimates`, `comps`      | Yahoo                                                                    |
| `ownership`                          | NSE: SEBI insider trading disclosures and quarterly shareholding         |
| `corporate_actions`                  | NSE                                                                      |
| `markets`                            | NSE (indices, movers, FII/DII, deals, results dates), RBI, Yahoo (world) |
| `macro_series`                       | OECD and BIS                                                             |
| `screen`                             | Yahoo, over the NIFTY 500                                                |
| `option_chain`, `option_payoff`      | NSE                                                                      |

## What to know

- NSE, Yahoo and the news feeds are public websites, not contracted data services. They can change or refuse
  requests without notice, and their terms cover personal use: check them before any commercial use.
- Run it with Bun, which the released program is built with (`bun dist/cli/main.js`). NSE's website filters
  automated clients: on 23 December 2026 its API left requests from Node unanswered, and could do the same to Bun.
  Prices, news and profiles have other sources; statements, flows, shareholding and corporate actions do not.
- Kite is used for quotes and candles only, through three read commands. Nothing here can place a real order; [paper trading](paper.md) is separate and does not use Kite.
  Sign in yourself with `kite auth login`, once a day; without it the other sources answer.
- News carries headlines and summaries, not full articles, and no sentiment score. `article` reads the document
  (PDF) of an exchange announcement; a scanned one has no text to read.
- Insider trades come from the disclosures filed with NSE. Since 2026 most promoter and director trades on the
  market are reported automatically by the depositories instead, and are not in that list: `ownership` says so on
  every answer. Compare the quarterly promoter holding, and search the news.
- Income statements are quarterly; balance sheets and cash flows are filed half-yearly.
- Some companies (Infosys, HCLTech) report to Yahoo in US dollars. `screen` lists them apart, and `profile`
  leaves out ratios that would divide rupees by dollars. `statements` gives their filed figures.
- Option chains come from NSE; intraday order books and full-text search of filings are not covered.
- Paper trading, swing rules and option strategies are in the [trading guide](trading-guide.md).

## Tests

`npm test` checks the readers offline.
