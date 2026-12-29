// SPDX-License-Identifier: Apache-2.0
/**
 * The home market: which listings a bare ticker means, which sources are asked first, and what decisions
 * are measured against. India unless TRADINGAGENTS_MARKET=us, which gives the original US setup back.
 */
export type Market = "in" | "us";

export const MARKET: Market = process.env.TRADINGAGENTS_MARKET?.trim().toLowerCase() === "us" ? "us" : "in";

/** Index names people type as if they were tickers, and the series each one is. */
const INDEX_NAMES: Record<string, string> = {
  NIFTY: "series:in.equity_index.nifty_50",
  NIFTY50: "series:in.equity_index.nifty_50",
  NIFTY_50: "series:in.equity_index.nifty_50",
  BANKNIFTY: "series:in.equity_index.nifty_bank",
  NIFTYBANK: "series:in.equity_index.nifty_bank",
  SENSEX: "series:in.equity_index.sensex",
  INDIAVIX: "series:in.volatility.india_vix",
};

/**
 * A key as this market reads it. In India a bare ticker is an NSE listing (so INFY is never New York's),
 * and the spellings people bring (NSE:INFY, BSE:INFY, INFY.NS, INFY.BO) become MIC keys. US listings are
 * named with their venue: XNAS:AAPL. `indices` also reads index names (NIFTY, BANKNIFTY).
 */
export function homeKey(key: string, { indices = false } = {}, market: Market = MARKET): string {
  if (market === "us") return key;
  const id = key.trim().replace(/^security:/i, "");
  const upper = id.toUpperCase();
  if (indices && INDEX_NAMES[upper]) return INDEX_NAMES[upper] as string;
  const venue = /^(NSE|BSE):(.+)$/.exec(upper);
  if (venue) return `${venue[1] === "NSE" ? "XNSE" : "XBOM"}:${venue[2]}`;
  if (id.includes(":")) return key;
  const yahoo = /^(.+)\.(NS|BO)$/.exec(upper);
  if (yahoo) return `${yahoo[2] === "NS" ? "XNSE" : "XBOM"}:${yahoo[1]}`;
  return `XNSE:${upper}`;
}

/** What decisions are compared with. */
export const HOME_BENCHMARK = MARKET === "us" ? "SPY" : "series:in.equity_index.nifty_50";

/** What every agent is told about the market it works in; empty for the US, which the prompts are written for. */
export const MARKET_BRIEF =
  MARKET === "us"
    ? ""
    : [
        "The home market is India (NSE and BSE), and these points replace any US convention in your other instructions.",
        "A bare ticker such as RELIANCE is its NSE listing; BSE listings are BSE:RELIANCE and US ones XNAS:AAPL or XNYS:IBM.",
        "The benchmark is the NIFTY 50 (series:in.equity_index.nifty_50), not SPY; sector indices are series such as series:in.equity_index.nifty_it, and find_instrument lists them.",
        "Money is in Indian rupees: one lakh is 100,000 and one crore 10,000,000. Fiscal years run April to March, so FY2027 ends in March 2027 and its Q1 is April to June 2026.",
        "Companies report under SEBI rules: quarterly results, with a balance sheet and cash flow only half-yearly, and exchange announcements rather than 10-K or 10-Q filings; filing_section has no text here, so read the announcements' summaries through news and their documents by link.",
        "What often moves Indian stocks: flows of foreign and domestic institutions (markets institutional_flows), promoter holding and its changes (ownership), RBI policy, the rupee, crude oil and overnight global markets.",
        "A cash flow filed with the second quarter covers the half year, not the quarter. State figures in crore as the statements give them, and check a percentage such as the distance from a high or low with calc.",
        "Before calling a large event unquantified (a settlement, an order, a rating), read its announcement with article: it gives the document's text. Treat a one-off as such when judging the next results. An earnings date is only confirmed when markets board_meetings lists it.",
        "Compare a company with others of its own industry; for a conglomerate, say that no close peer exists.",
        "Options: NSE index options (NIFTY, BANKNIFTY) and stock options are European and settle in cash; option_chain gives prices, implied volatility and open interest, option_payoff what a position can make or lose, and option_strategy plans, tests on past expiries and paper-trades ready-made strategies. Before proposing an option trade, run option_payoff and state the most it can lose in rupees, the breakeven and the days left; prefer positions whose loss has a limit, and say that most option buyers lose their premium to time. Weekly index options lose value fastest in their last days.",
        "Swing trades: the swing tool has rules with backtests. Give every trade idea an entry, a stop and a size from what the stop puts at risk, and report a backtest as it came out, also when the rule did worse than holding.",
        "The regular session is 09:15 to 15:30 IST (UTC+5:30).",
      ].join(" ");
