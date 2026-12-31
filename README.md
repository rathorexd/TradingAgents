# India Trading Platform

A research and paper trading platform for the Indian stock market, by [rathorexd](https://github.com/rathorexd).
It reads NSE data, runs AI research agents over it, tests share and option strategies on past data with real
Indian charges, and trades them in a paper account on live prices.

**Virtual money only. Nothing here sends an order to a broker.**

## What it does

- **Indian market data.** Quotes, price history, technicals, company results, filings, shareholding, insider
  disclosures, corporate actions, FII/DII flows, option chains and news, from NSE and other public sources.
- **AI research agents.** Ask a question about a company or the market and the agents gather results,
  valuation, technicals, ownership and news, then answer with their sources.
- **Paper trading.** An account of ₹10,00,000 in virtual money for shares and options, with Indian brokerage and
  statutory charges, cash set aside for options sold, and limits on position size and daily loss.
- **Option strategies.** Eleven loss-limited strategies planned on live chains, tested on past expiries, chosen
  by market regime, opened and closed by rule, plus a study of the volatility risk premium.
- **Strategy labs.** Thousands of option, swing and intraday variants tested at once, chosen walk-forward, so a
  result is reported only on data the choice never saw.
- **A live watcher.** Trades the paper account through the session: a monthly share portfolio, swing rules, and
  option positions closed at their levels.
- **Live screens.** Tick-by-tick screens for shares and for option positions with a live chain, on Upstox's feed.

## Quick start

```sh
git clone https://github.com/rathorexd/TradingAgents.git
cd TradingAgents
npm ci
alias tradingagents-in="$PWD/node_modules/.bin/bun $PWD/src/cli/main.tsx"

tradingagents-in options strategies            # the ready-made option strategies
tradingagents-in options chain NIFTY           # a live option chain
tradingagents-in options test NIFTY all        # every strategy on the past year's expiries
tradingagents-in paper                         # the paper account
```

Full instructions, including the optional Upstox token for live ticks: [SETUP.md](SETUP.md).

## Commands

| Command | What it is for |
| --- | --- |
| `tradingagents-in -p "question"` | one research question answered by the agents |
| `tradingagents-in paper` | the paper account: value, holdings, orders |
| `tradingagents-in options` | plan, test, scan, trade and watch option strategies |
| `tradingagents-in swing` | swing rules: signals, backtests, walk-forward tests |
| `tradingagents-in stocks` | your own list of shares |
| `tradingagents-in live` | the watcher that trades the paper account |
| `tradingagents-in intraday` | intraday tactics on the tick feed, and their live screen |

Each prints its own help when run with `help`.

## What the tests have said so far

The platform reports results after charges and out of sample, including when they lose. As of 30 December 2026:

- **A monthly share portfolio** is the one strategy that held up: +15.2% a year with a deepest fall of 24.9%
  from 2019, on data its settings were not chosen on.
- **NIFTY weekly options** look priced about right for simple rules: of 5,940 variants, the average of every
  family lost about what a trade costs, and choosing by the past did not carry forward.
- **Intraday tactics on shares** did not pay their charges: 2 of 144 made money in a year.

The details and every number are in [docs/trading-guide.md](docs/trading-guide.md). Past results are not a
promise, and paper fills are kinder than real ones.

## Documentation

- [SETUP.md](SETUP.md): install and how-to
- [HANDOVER.md](HANDOVER.md): the options work, for whoever continues it
- [docs/trading-guide.md](docs/trading-guide.md): paper trading, swing, options, the watcher, the labs
- [docs/india.md](docs/india.md): the Indian data tools and their sources
- [docs/paper.md](docs/paper.md): how the paper account fills orders
- [docs/usage.md](docs/usage.md), [docs/models.md](docs/models.md), [docs/configuration.md](docs/configuration.md):
  sessions, models and settings of the agent framework

## Disclaimer

For research and education. This is not investment advice. Data comes from public websites that can be late or
wrong. Do not trade real money on the strength of a backtest or a paper account.

## Licence and credits

Apache-2.0: see [LICENSE](LICENSE). The agent framework this platform is built on is
[TradingAgents](https://github.com/TauricResearch/TradingAgents) by Tauric Research, also Apache-2.0; its
copyright notices are kept in the source files as that licence requires. The Indian market layer (data tools,
paper trading, options, swing, intraday, labs and screens) is the work of this repository.
