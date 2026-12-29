// SPDX-License-Identifier: Apache-2.0
/** What the data tools say of themselves when the home market is India: the sources differ, so what to ask does. */
import type { Tool } from "./tool.js";

const DESCRIPTIONS: Record<string, string> = {
  statements:
    "One financial statement of an NSE-listed company from the results it filed, newest period first, in rupees, " +
    "consolidated where the company files it. Income statements are quarterly; balance sheets and cash flows are filed " +
    "half-yearly, and a cash flow covers the year to date, as its dates say. Up to 3 periods per call; page with " +
    '`after`. Every line can be referenced, such as {"ref":"e4","path":"periods[0].lines"}.',
  filings:
    "An NSE-listed company's exchange announcements of the past year, newest first: results, board meetings, orders, " +
    "credit ratings, investor presentations, each with the link to its document. `forms` keeps those whose subject " +
    "holds a word, such as RESULT or RATING. News by symbol gives the same announcements with summaries.",
  filing_section:
    "Not available for Indian companies: list announcements with news (symbol) and read one with article.",
  news:
    "News, newest first, every third an exchange announcement when a company has any: the Indian and world markets' latest (no symbol or query), one company's (symbol: its NSE " +
    "announcements with summaries, and press articles), or on a question (query), narrowed by words from topic and " +
    "event type. The feeds state no tone or impact, so sentiment and impact do not narrow anything. Page with `after`.",
  article:
    "One article or announcement that news listed, by its id. An exchange announcement (nse- ids) comes with the text of its " +
    "document: read it for amounts and terms. Press articles have a summary and link only.",
  ownership:
    "Who trades and holds an NSE-listed company's shares. view insider (the default): trades by promoters, directors " +
    "and employees disclosed under SEBI's insider trading rules, newest first, with the mode of each; codes P and S are " +
    "market purchases and sales. Most promoter trades on the market are reported elsewhere since 2026 and missing here: " +
    "check news as well. view institutional: the quarter's shareholding pattern: promoters, mutual funds, " +
    "insurers, foreign portfolio investors, the public, and every holder named with 1% or more.",
  corporate_actions:
    "An NSE-listed security's dividends, bonuses and splits (a bonus of 1:1 reads as 2 shares for each 1), rights, " +
    "buybacks and demergers by ex-date, newest first. An empty list does not establish that there were none.",
  macro_series:
    "An Indian macro series, monthly: CPI inflation, the RBI's repo rate, the 10-year government bond yield, " +
    "industrial and manufacturing production. Name it or give its key from an earlier answer.",
  find_instrument:
    "Find Indian companies and ETFs by name, Indian and world indices, rupee pairs and commodities, and get their keys " +
    "for quote, price_history and technicals. An NSE ticker works in those tools as it is.",
  markets:
    "Today's Indian market, one view per call: equity_summary (main indices, breadth), indices (with P/E, P/B and " +
    "yields), sectors (ranked by the day), sector_rotation (ranked over 30 days), gainers, losers, most_active, " +
    "volatility (India VIX), institutional_flows (FII and DII buying and selling, in crore), large_deals (block and bulk " +
    "deals with who dealt), board_meetings (announced dates of results), central_banks (RBI policy rates), " +
    "rate_indicators, yield_curve (Indian government bills and bonds), and for the world around it fx (rupee pairs), " +
    "energy, metals, cross_asset (world indices, dollar, US yield, oil, gold). Other views have no source here.",
  screen:
    "Rank a sector's NIFTY 500 companies by one line for one fiscal year: Revenue, Net Profit, Operating Income, EBITDA, " +
    "Profit Before Tax, Total Assets, Total Debt, Total Equity, Operating Cash Flow or Free Cash Flow; or by its change " +
    "from the year before. The fiscal year is the calendar year it ends in: 2026 is April 2025 to March 2026.",
};

export function describedForIndia(tool: Tool): Tool {
  const description =
    DESCRIPTIONS[tool.name] ??
    tool.description
      .replaceAll("a US-listed", "an NSE- or BSE-listed")
      .replaceAll("A US-listed", "An NSE- or BSE-listed")
      .replaceAll("US-listed", "NSE- or BSE-listed");
  return { ...tool, description };
}
