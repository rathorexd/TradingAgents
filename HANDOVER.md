# Handover: option strategies on Indian markets

For the person taking over the options work, and for the AI coding assistant they work with. Read
[SETUP.md](SETUP.md) first to get it running. Results quoted here are from the tests described in
[docs/trading-guide.md](docs/trading-guide.md) sections 4 and 8; rerun them before relying on a number.

## The task

Test the option strategies that exist, and create new ones, on Indian index and share options (NSE; SENSEX in the
lab). Paper trading only. The goal is to learn whether any strategy survives costs on data it was not chosen on.

## Hard rules

- **No real orders.** Nothing in this repository sends an order to a broker, and nothing may be added that does
  without the owner's explicit approval. Upstox is used to read data only. Kite is used to read quotes only.
- **No secrets in the repository or in a chat.** Tokens live in `~/.tauric/tradingagents`; `.gitignore` refuses
  `*.token` and `token.txt`. Do not read, print or commit a token.
- **Be slow with NSE.** One request at a time, never in bursts: it answers 403 to the whole address afterwards.
  Stop on a 403 instead of retrying. Stay under Upstox's 2,000 requests per half hour.
- **Do not push to `TauricResearch/TradingAgents`** (the `origin` remote of the original clone) or to `main`.
  Work on `india-trading-platform` or a branch of it.
- **Report what a test said, including when it lost.** Most of what was tested here lost money after costs, and
  the documents say so. Keep that standard.

## Where the options code is

| File | What it holds |
| --- | --- |
| `src/options/strategies.ts` | `STRATEGIES` (the eleven, as legs set by percent from the money), `planOf` (a plan on a live chain), `testStrategy` (past expiries, held to the end) |
| `src/options/auto.ts` | the chooser: `regimeOf` (trend and whether options are cheap or dear), `choose`, `replay` (the past year day by day), `EXITS` (close at half the most gain or loss), `chanceOfSkill` |
| `src/options/vrp.ts` | the volatility risk premium study: implied against realised, a forecast, what selling earned |
| `src/options/desk.ts` | `OptionDesk`: everything the commands call; `managedOf` (closing levels), `openable` and `OPENING` (what the watcher may open) |
| `src/options/report.ts` | the text of every options report |
| `src/options/screen.ts`, `watch.ts` | the live screen (`options watch`) |
| `src/options/tools.ts` | the same abilities as tools for the agents |
| `src/compute/options.ts` | pricing: implied volatility, Greeks, `boundsOf` (most gain and loss), breakevens |
| `src/contracts/option.ts` | contract names: `NFO:NIFTY-05JAN27-24600-CE` |
| `src/data/india/options.ts` | option chains and past contracts from NSE |
| `src/data/india/upstox.ts`, `upstox-feed.ts` | Upstox: instruments, candles, expired contracts, the tick feed |
| `src/paper/` | the paper account: `broker.ts`, `charges.ts` (Indian charges), `margin.ts` (cash set aside), `fills.ts` |
| `src/cli/options.ts` | the `options` command |
| `scripts/lab-options-data.ts`, `scripts/lab-options.ts` | the options lab |
| `tests/options.test.ts` | ten tests of the above |

The flow of a command: `src/cli/main.tsx` → `src/cli/options.ts` → `OptionDesk` → data providers and the paper
broker.

## How to add a strategy

**A fixed set of legs.** Add an entry to `STRATEGIES` in `src/options/strategies.ts`:

```ts
{
  id: "broken-wing-condor",
  name: "Broken-wing condor",
  view: "what it is for, in one line",
  legs: [leg("buy", "PE", -4), leg("sell", "PE", -1.5), leg("buy", "CE", 3), leg("sell", "CE", 1.5)],
},
```

`away` is percent from the money (negative is below). It is then available to `options plan`, `test`, `trade` and
`test all` with no other change. Every sold leg needs a bought leg that covers it: the paper account refuses naked
selling, and `planOf` reports a problem instead of a plan.

**A rule with entries, exits or filters** (time of day, days before expiry, stops, a volatility filter). Add a
family to `scripts/lab-options.ts`, which runs variants minute by minute on real contract prices with charges and
half a spread, then chooses walk-forward. This is the right place for anything beyond "open N days before expiry
and hold".

**What the chooser picks.** `choose` in `src/options/auto.ts` maps a regime to a strategy; `CHEAP` and `DEAR` set
the thresholds. `options replay` tests a change to it over the past year.

Not possible yet without new code: legs in different expiries (calendar and diagonal spreads), strikes set by delta
instead of percent, adjustments to an open position, and intraday tests on share options.

## What has been tested, and what it said

1. **Eleven strategies held to expiry** (`options test NIFTY all`; NIFTY weekly, 48 trades, closing prices). Iron
   condor +₹18,490, bull put spread −₹58,281, long straddle −₹1,41,549. Too few trades to tell luck from an edge.
2. **Volatility risk premium** (`options vrp NIFTY`; 130 weekly expiries, December 2023 to December 2026). Options
   priced in 12.8% a year against 10.8% realised, so the premium exists. Selling it every week with an iron
   butterfly made ₹83,418 in three years with a deepest fall of ₹99,769; chance of skill 59%. Selling only when
   options were dear against a forecast lost ₹55,691 over 47 trades.
3. **The options lab** (5,940 variants, one-minute contract prices, 116 NIFTY weekly expiries, October 2024 to
   December 2026). 16% of variants made money at one lot; the average of every family lost by about what a trade
   costs. Choosing by the past and trading the next quarter lost. The steadiest pocket on NIFTY lost on SENSEX.
   SENSEX on its own gave the same picture.
4. **Published evidence** (a literature review on 30 December 2026). No verified study either way for iron
   condors, credit spreads or calendars in India for a retail account. SEBI's studies: about nine in ten individual
   derivatives traders lose.

The conclusion so far: NIFTY weekly options look priced about right for simple rules after retail costs. That is a
finding about what was tested, not about everything.

## What has not been tested (where to look next)

- Calendar and diagonal spreads, and anything across two expiries.
- Share options beyond the chooser's picks; monthly expiries; BANKNIFTY.
- Skew trades, dispersion, gamma scalping, delta-hedged positions.
- Strikes chosen by delta; position adjustments; event trades around results and policy days.
- Periods before October 2024 by the minute, and volatile regimes: the lab's 27 months were mostly calm.
- Real fills: tests assume half a spread of 0.5% of the premium and a whole fill.

## How a result is judged here

- After charges (`src/paper/charges.ts`: brokerage, STT, exchange, SEBI, stamp duty, GST) and a spread.
- Out of sample: chosen on earlier data, reported on later data never seen by the choice.
- Against how many variants were tried: `luckOf` in `src/swing/walk.ts` and `chanceOfSkill` in
  `src/options/auto.ts` lower a result's standing when it is the best of many.
- On a second market where possible: a NIFTY finding that fails on SENSEX is treated as chance.

## State of the paper account logic

- The watcher (`live`) closes an option position at half its most gain or half its most loss, and can open small,
  loss-limited positions once a day (2 new a day, 4 underlyings at most, 1.5% of the account each, 10% in all).
- The watcher's share picks were not replayed over history; only NIFTY's weekly choices were.
- The feed is replaced after 30 seconds of silence. This was added on 30 December 2026 after a feed froze for 90
  minutes; it has a test but has not yet been seen to recover a real freeze.
- A new clone starts with an empty account of ₹10,00,000; the previous owner's account is not in the repository.

## Conventions

- TypeScript, strict, with `exactOptionalPropertyTypes`; imports end in `.js`; every file starts with the SPDX
  header; Biome formats (line width 110). Run `npx biome check --write <files>`, never with `--unsafe`.
- Before calling something done: `node_modules/.bin/bun test tests`, `npx tsc -p tsconfig.json --noEmit` and
  Biome, all clean. Add a test in `tests/options.test.ts` for new logic.
- Prose in reports and documents is plain: say what a number is, in rupees, after charges.
- Commit only when the owner asks.
