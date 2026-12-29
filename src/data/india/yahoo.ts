// SPDX-License-Identifier: Apache-2.0
/**
 * Yahoo for India: prices of NSE and BSE listings, Indian and world indices, the rupee and commodities;
 * company profiles, analysts' estimates, and the yearly figures sector screens rank. Its fundamentals are
 * restated in place, so they carry no filing: results as filed come from NSE.
 */
import YahooFinance from "yahoo-finance2";
import { addDays, dayOf, errorText } from "../../contracts/index.js";
import type {
  Call,
  CrossSectionRow,
  DailyBars,
  DataProvider,
  Instrument,
  MarketView,
  MarketViewName,
  Quote,
  SECTORS,
} from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";
import {
  answeredOrThrown,
  barsOf,
  called,
  quoteOf,
  type YahooChart,
  type YahooQuote,
} from "../yahoo/provider.js";
import { Kept, type NseClient } from "./http.js";
import { listingOf, REFERENCES, referenceFor } from "./listings.js";
import { csvRows, numberOf } from "./parse.js";
import { technicalsOf } from "./technicals.js";

const NAME = "Yahoo";
const HOUR = 3_600_000;

type Module = { fetchOptions?: RequestInit; validateResult?: boolean };
type Json = Record<string, unknown>;
type Client = {
  quote(symbol: string | string[], options: unknown, module: Module): Promise<YahooQuote | undefined>;
  chart(symbol: string, options: unknown, module: Module): Promise<YahooChart>;
  quoteSummary(
    symbol: string,
    options: { modules: string[] },
    module: Module,
  ): Promise<Record<string, Json | undefined>>;
  fundamentalsTimeSeries(
    symbol: string,
    options: unknown,
    module: Module,
  ): Promise<(Json & { date?: Date })[]>;
};

function clientOf(fetchImpl: typeof globalThis.fetch = fetch): Client {
  const silent = { info() {}, warn() {}, error() {}, debug() {}, dir() {} };
  return new YahooFinance({
    suppressNotices: ["yahooSurvey", "ripHistorical"],
    logger: silent,
    fetch: answeredOrThrown(fetchImpl),
  } as never) as unknown as Client;
}

/** How Yahoo spells what `key` names, and the key answers carry. */
function spelled(key: string): { yahoo: string; key: string; name?: string } {
  const reference = referenceFor(key);
  if (reference) return { yahoo: reference.yahoo, key: reference.key, name: reference.name };
  const { venue, symbol } = listingOf(key, NAME, ["XNSE", "XBOM"]);
  return { yahoo: `${symbol}.${venue === "XNSE" ? "NS" : "BO"}`, key: `${venue}:${symbol}` };
}

const VENUES: Record<string, string> = { ".NS": "NSI", ".BO": "BSE" };

const module = (call?: Call): Module => ({
  validateResult: false,
  fetchOptions: call?.signal ? { signal: call.signal } : {},
});
const none = (what: string) => new DataError("no_data", what, { source: NAME });
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const str = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const day = (value: unknown): string | null =>
  value instanceof Date
    ? value.toISOString().slice(0, 10)
    : typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)
      ? value.slice(0, 10)
      : null;
/** An object without its empty fields. */
const given = (fields: Json): Json =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));

/** The rows of the views Yahoo serves: what each quotes. */
const VIEWS: Partial<Record<MarketViewName, readonly string[]>> = {
  fx: ["fx:USDINR", "fx:EURINR", "fx:GBPINR", "fx:JPYINR", "series:global.fx.dollar_index"],
  energy: ["future:IFEU:BRN", "future:XNYM:CL", "future:XNYM:NG"],
  metals: ["future:XCEC:GC", "future:XCEC:SI", "future:XCEC:HG"],
  cross_asset: REFERENCES.filter(
    (one) =>
      one.key.startsWith("series:global.") ||
      ["series:in.equity_index.nifty_50", "fx:USDINR", "future:IFEU:BRN", "future:XCEC:GC"].includes(one.key),
  ).map((one) => one.key),
};

// Screens ----------------------------------------------------------------------------------------

type Sector = (typeof SECTORS)[number];
/** NSE's industries as the GICS sector each is nearest to. */
const GICS: Record<string, Sector> = {
  "Oil Gas & Consumable Fuels": "energy",
  "Metals & Mining": "materials",
  Chemicals: "materials",
  "Construction Materials": "materials",
  "Forest Materials": "materials",
  "Capital Goods": "industrials",
  Construction: "industrials",
  Services: "industrials",
  Diversified: "industrials",
  "Automobile and Auto Components": "consumer_discretionary",
  "Consumer Durables": "consumer_discretionary",
  "Consumer Services": "consumer_discretionary",
  Textiles: "consumer_discretionary",
  "Fast Moving Consumer Goods": "consumer_staples",
  Healthcare: "health_care",
  "Financial Services": "financials",
  "Information Technology": "information_technology",
  Telecommunication: "communication_services",
  "Media Entertainment & Publication": "communication_services",
  Power: "utilities",
  Utilities: "utilities",
  Realty: "real_estate",
};
/** The lines a screen can rank by, as people write them, and where Yahoo has each. */
const LINES: readonly {
  match: RegExp;
  module: "financials" | "balance-sheet" | "cash-flow";
  /** The first of these the year has. */
  fields: readonly string[];
}[] = [
  {
    match: /^(total )?(revenues?|sales|income from operations|revenue from operations)$/,
    module: "financials",
    fields: ["totalRevenue", "operatingRevenue"],
  },
  {
    match: /^(net (income|profit)|profit after tax|pat|profit loss for (the )?period)/,
    module: "financials",
    fields: ["netIncomeCommonStockholders", "netIncome"],
  },
  { match: /^(operating (income|profit)|ebit$)/, module: "financials", fields: ["operatingIncome"] },
  { match: /^ebitda$/, module: "financials", fields: ["EBITDA", "normalizedEBITDA"] },
  { match: /^(profit before tax|pretax income|pbt)/, module: "financials", fields: ["pretaxIncome"] },
  { match: /^(total )?assets$/, module: "balance-sheet", fields: ["totalAssets"] },
  { match: /^(total )?(debt|borrowings)$/, module: "balance-sheet", fields: ["totalDebt"] },
  {
    match: /^(total )?(equity|net worth|stockholders.? equity|shareholders.? equity)$/,
    module: "balance-sheet",
    fields: ["commonStockEquity", "stockholdersEquity"],
  },
  {
    match: /^(operating cash flow|cash flows? from.*operat)/,
    module: "cash-flow",
    fields: ["operatingCashFlow", "cashFlowFromContinuingOperatingActivities"],
  },
  { match: /^free cash flow$/, module: "cash-flow", fields: ["freeCashFlow"] },
];
const CONSTITUENTS = "https://nsearchives.nseindia.com/content/indices/ind_nifty500list.csv";
const INDEX_DAYS = "https://nsearchives.nseindia.com/content/indices/ind_close_all_";
const AT_ONCE = 8;

export function yahooIndiaProvider(options: {
  nse: NseClient;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
  client?: Client;
}): DataProvider {
  const client = options.client ?? clientOf(options.fetch);
  const now = options.now ?? (() => new Date());
  const kept = new Kept();

  const labelled = (
    instrument: Instrument | null | undefined,
    at: { key: string; name?: string },
  ): Instrument => ({
    ...instrument,
    key: at.key,
    name: at.name ?? instrument?.name ?? at.key,
  });
  const onVenue = (yahoo: string, exchange: string | undefined) => {
    const wanted = VENUES[yahoo.slice(-3)];
    if (wanted && exchange !== wanted)
      throw new DataError("unsupported", `Yahoo's ${yahoo} is a listing on ${exchange ?? "another venue"}`, {
        source: NAME,
      });
  };

  const quote = async (key: string, call?: Call): Promise<Quote> => {
    const at = spelled(key);
    const raw = await called(() => client.quote(at.yahoo, {}, module(call)));
    if (raw?.regularMarketPrice === undefined) throw none(`Yahoo has no quote for ${key}`);
    onVenue(at.yahoo, raw.exchange);
    const read = quoteOf(raw);
    return { ...read, instrument: labelled(read.instrument, at) };
  };

  /** The currency each company's accounts are in, for those Yahoo states it of. */
  const reporting = async (symbols: string[], call?: Call): Promise<Map<string, string>> => {
    const found = new Map<string, string>();
    for (let at = 0; at < symbols.length; at += 50) {
      const part = symbols.slice(at, at + 50).map((symbol) => `${symbol}.NS`);
      const answers = (await called(() => client.quote(part, {}, module(call)))) as unknown as Json[];
      for (const one of answers) {
        const currency = str(one.financialCurrency);
        if (currency) found.set(String(one.symbol).replace(/\.NS$/, ""), currency);
      }
    }
    return found;
  };

  /**
   * For hours after a session Yahoo can give its bar with the open, high and low but no close, while stating the
   * session's last price beside it: that price, of the same day, is then the close.
   */
  const closed = (answer: YahooChart) => {
    const row = answer.quotes.at(-1);
    const meta = answer.meta as YahooChart["meta"] & {
      regularMarketPrice?: number;
      regularMarketTime?: Date;
    };
    const [price, at] = [meta.regularMarketPrice, meta.regularMarketTime];
    if (!row || (row.close !== null && row.close !== undefined) || !row.open || !row.high || !row.low) return;
    if (typeof price !== "number" || !Number.isFinite(price) || !(at instanceof Date)) return;
    const india = (instant: Date) => dayOf(new Date(instant.getTime() + 5.5 * HOUR));
    // Of that session, within its range, and the session over (barsOf leaves out one under way).
    if (india(at) !== india(row.date) || price > row.high || price < row.low) return;
    Object.assign(row, { close: price, adjclose: price });
  };

  /** NSE's own closes for the sessions Yahoo left empty in one of NSE's indices, a few at most. */
  const filled = async (
    key: string,
    answer: YahooChart,
    window: { from: string; to: string },
    call?: Call,
  ) => {
    const reference = referenceFor(key);
    if (!reference?.kite?.startsWith("NSE:")) return;
    const names = [reference.name, reference.kite.slice(4)].map((name) => name.toUpperCase());
    const empty = answer.quotes
      .map((row) => ({ row, date: dayOf(new Date(row.date.getTime() + 5.5 * HOUR)) }))
      .filter(({ row, date }) => row.close === null && date >= window.from && date <= window.to)
      .slice(-5);
    await Promise.all(
      empty.map(async ({ row, date }) => {
        const [year, month, dayOfMonth] = date.split("-");
        try {
          const file = await options.nse.document(
            `${INDEX_DAYS}${dayOfMonth}${month}${year}.csv`,
            call,
            24 * HOUR,
          );
          const found = csvRows(file).find((one) => names.includes(one["Index Name"]?.toUpperCase() ?? ""));
          const close = numberOf(found?.["Closing Index Value"]);
          if (!found || close === null) return;
          Object.assign(row, {
            open: numberOf(found["Open Index Value"]),
            high: numberOf(found["High Index Value"]),
            low: numberOf(found["Low Index Value"]),
            close,
            adjclose: close,
            // Yahoo counts an index's volume in thousands.
            volume: Math.round((numberOf(found.Volume) ?? 0) / 1000) || null,
          });
        } catch (error) {
          // The session stays flagged as missing.
          if (!(error instanceof DataError)) throw error;
        }
      }),
    );
  };

  const daily = async (
    key: string,
    window: { from: string; to: string },
    call?: Call,
  ): Promise<DailyBars> => {
    const at = spelled(key);
    const answer = await called(() =>
      client.chart(
        at.yahoo,
        { period1: window.from, period2: addDays(window.to, 8), interval: "1d" },
        module(call),
      ),
    );
    onVenue(at.yahoo, answer.meta.exchangeName);
    await filled(key, answer, window, call);
    closed(answer);
    const read = barsOf(answer, window, now());
    return { ...read, instrument: labelled(read.instrument, at) };
  };

  const summary = (key: string, _call?: Call) => {
    const listing = listingOf(key, NAME, ["XNSE", "XBOM"]);
    const at = spelled(key);
    const modules = [
      "assetProfile",
      "summaryDetail",
      "financialData",
      "defaultKeyStatistics",
      "calendarEvents",
      "recommendationTrend",
      "earningsTrend",
      "price",
    ];
    return kept.get(at.yahoo, 5 * 60_000, async () => {
      const read = await called(() => client.quoteSummary(at.yahoo, { modules }, module()));
      const price = read.price ?? {};
      const instrument: Instrument = {
        key: at.key,
        name: str(price.longName) ?? str(price.shortName) ?? listing.symbol,
        currency: str(price.currency) ?? "INR",
        venue: listing.venue,
      };
      const part = (name: string) => read[name] ?? {};
      return { instrument, part };
    });
  };

  const view = async (name: MarketViewName, call?: Call): Promise<MarketView> => {
    const keys = VIEWS[name];
    if (!keys)
      throw new DataError("unsupported", `Yahoo has no ${name.replaceAll("_", " ")} view here`, {
        source: NAME,
      });
    const answers = await Promise.allSettled(keys.map((key) => quote(key, call)));
    const rows = answers.flatMap((answer, i) =>
      answer.status === "fulfilled"
        ? [
            {
              instrument: answer.value.instrument?.name ?? keys[i],
              key: keys[i],
              price: answer.value.price ?? null,
              currency: answer.value.instrument?.currency ?? null,
              change: { absolute: answer.value.change ?? null, percent: answer.value.change_percent ?? null },
              time: answer.value.price_time ?? null,
            },
          ]
        : [],
    );
    const failed = answers.find((answer) => answer.status === "rejected");
    if (!rows.length && failed?.status === "rejected") throw failed.reason;
    return {
      rows,
      summary: { note: "each market has its own hours: a row's time says when its price is from" },
      missing: answers.flatMap((answer, i) =>
        answer.status === "rejected" ? [{ key: keys[i] as string, reason: errorText(answer.reason) }] : [],
      ),
      coverage: null,
      through: null,
      stale: null,
      more: false,
    };
  };

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote,
        many: async (keys, call) => {
          const answers = await Promise.allSettled(keys.map((key) => quote(key, call)));
          return {
            quotes: answers.flatMap((answer, i) =>
              answer.status === "fulfilled" ? [{ instrument: keys[i] as string, quote: answer.value }] : [],
            ),
            errors: answers.flatMap((answer, i) => {
              if (answer.status === "fulfilled") return [];
              if (!(answer.reason instanceof DataError)) throw answer.reason;
              return [
                { instrument: keys[i] as string, message: answer.reason.message, kind: answer.reason.kind },
              ];
            }),
          };
        },
      },
      priceHistory: {
        daily,
        dailyPair: async ([first, second], window, call) => [
          await daily(first, window, call),
          await daily(second, window, call),
        ],
        referenceRates: async (pair, window, call) => {
          const read = await daily(pair, window, call);
          return {
            ...(read.instrument ? { instrument: read.instrument } : {}),
            basis: "daily market closes from Yahoo, not RBI or FBIL reference rates",
            rates: read.bars.map((bar) => ({ date: bar.date, value: bar.close ?? null })),
            complete: null,
            earlier_end: read.earlier_end,
          };
        },
        intraday: async (key, { interval, start, end }, call) => {
          const at = spelled(key);
          // Yahoo keeps 60 days of 15-minute bars and two years of hourly ones.
          const history = addDays(dayOf(now()), interval === "15m" ? -59 : -729);
          const from = [start.slice(0, 10), history].sort().at(-1) as string;
          const until = end ? (end.length === 10 ? addDays(end, 1) : end) : now().toISOString();
          if (until <= from) throw none(`Yahoo has ${interval} bars from ${history} only`);
          const answer = await called(() =>
            client.chart(
              at.yahoo,
              {
                period1: new Date(from),
                period2: new Date(until),
                interval: interval === "1h" ? "60m" : "15m",
              },
              module(call),
            ),
          );
          onVenue(at.yahoo, answer.meta.exchangeName);
          const zone = answer.meta.exchangeTimezoneName ?? "Asia/Kolkata";
          const dates = new Intl.DateTimeFormat("en-CA", { timeZone: zone });
          const length = interval === "1h" ? HOUR : HOUR / 4;
          const bars = answer.quotes
            .filter((row) => num(row.close) !== null)
            .map((row) => ({
              start: row.date.toISOString(),
              date: dates.format(row.date),
              open: num(row.open),
              high: num(row.high),
              low: num(row.low),
              close: num(row.close),
              volume: num(row.volume),
              revision:
                row.date.getTime() + length <= now().getTime()
                  ? ("final" as const)
                  : ("provisional" as const),
            }));
          const page = bars.slice(-400);
          return {
            instrument: labelled({ currency: answer.meta.currency ?? null }, at),
            price_basis: "split_adjusted, dividends not adjusted",
            bars: page,
            missing_sessions: 0,
            incomplete_because:
              from > start.slice(0, 10) ? `the source keeps ${interval} bars from ${history} only` : null,
            history_from: history,
            earlier_end:
              page.length < bars.length
                ? new Date(Date.parse((page[0] as { start: string }).start) - 1000).toISOString()
                : null,
          };
        },
      },
      technicals: {
        latest: async (key, call) => {
          if (parseInstrument(key).kind === "fx")
            throw new DataError("unsupported", "Yahoo's currency closes give no technicals here", {
              source: NAME,
            });
          const today = dayOf(now());
          const bars = await daily(key, { from: addDays(today, -600), to: today }, call);
          if (!bars.bars.length) throw none(`Yahoo has no daily bars for ${key}`);
          return technicalsOf(bars);
        },
      },
      profiles: {
        profile: async (key, call) => {
          const { instrument, part } = await summary(key, call);
          const [about, detail, finance, stats] = [
            "assetProfile",
            "summaryDetail",
            "financialData",
            "defaultKeyStatistics",
          ].map(part) as [Json, Json, Json, Json];
          const debt = num(finance.debtToEquity);
          // Accounts in dollars against a price in rupees: Yahoo divides one by the other as they stand.
          const mixed = (finance.financialCurrency ?? "INR") !== (instrument.currency ?? "INR");
          const across = (value: unknown) => (mixed ? null : num(value));
          return {
            instrument,
            sector: str(about.sector),
            industry: str(about.industry),
            country: str(about.country),
            financial_currency: str(finance.financialCurrency),
            market_cap: num(detail.marketCap),
            enterprise_value: across(stats.enterpriseValue),
            pe_ratio: num(detail.trailingPE),
            forward_pe: num(detail.forwardPE),
            peg_ratio: num(stats.pegRatio),
            price_to_book: across(stats.priceToBook),
            price_to_sales: across(detail.priceToSalesTrailing12Months),
            profit_margin: num(finance.profitMargins),
            operating_margin: num(finance.operatingMargins),
            return_on_assets: num(finance.returnOnAssets),
            return_on_equity: num(finance.returnOnEquity),
            revenue_growth: num(finance.revenueGrowth),
            earnings_growth: num(finance.earningsGrowth),
            total_cash: num(finance.totalCash),
            total_debt: num(finance.totalDebt),
            // Yahoo states it in percent.
            debt_to_equity: debt === null ? null : Number((debt / 100).toFixed(4)),
            current_ratio: num(finance.currentRatio),
            quick_ratio: num(finance.quickRatio),
            dividend_rate: num(detail.dividendRate),
            dividend_yield: num(detail.dividendYield),
            payout_ratio: num(detail.payoutRatio),
            // Yahoo's betas of Indian shares are not against an Indian index (0.15 for Reliance): beta computes one.
            beta: null,
            shares_outstanding: num(stats.sharesOutstanding),
            float_shares: num(stats.floatShares),
            employees: num(about.fullTimeEmployees),
            website: str(about.website),
            description: str(about.longBusinessSummary),
          };
        },
        analyst: async (key, call) => {
          const { part } = await summary(key, call);
          const finance = part("financialData");
          const trend = ((part("recommendationTrend").trend as Json[] | undefined) ?? [])[0];
          const estimates = ((part("earningsTrend").trend as Json[] | undefined) ?? []).flatMap((one) => {
            const eps = (one.earningsEstimate ?? {}) as Json;
            const revenue = (one.revenueEstimate ?? {}) as Json;
            return num(eps.avg) === null
              ? []
              : [
                  given({
                    period_ending: day(one.endDate),
                    eps_estimate: num(eps.avg),
                    eps_low: num(eps.low),
                    eps_high: num(eps.high),
                    eps_year_before: num(eps.yearAgoEps),
                    revenue_estimate: num(revenue.avg),
                    analysts: num(eps.numberOfAnalysts),
                  }),
                ];
          });
          if (num(finance.targetMeanPrice) === null && !estimates.length)
            throw none(`Yahoo has no analysts' estimates for ${key}`);
          return given({
            recommendation: str(finance.recommendationKey)?.replaceAll("_", " "),
            analysts: num(finance.numberOfAnalystOpinions),
            current_price: num(finance.currentPrice),
            target_low_price: num(finance.targetLowPrice),
            target_mean_price: num(finance.targetMeanPrice),
            target_median_price: num(finance.targetMedianPrice),
            target_high_price: num(finance.targetHighPrice),
            currency: "INR",
            ratings: trend
              ? given({
                  strong_buy: num(trend.strongBuy),
                  buy: num(trend.buy),
                  hold: num(trend.hold),
                  sell: num(trend.sell),
                  strong_sell: num(trend.strongSell),
                })
              : null,
            estimates,
          });
        },
        calendar: async (key, call) => {
          const { part } = await summary(key, call);
          const events = part("calendarEvents");
          const earnings = (events.earnings ?? {}) as Json;
          const date = day(((earnings.earningsDate as unknown[] | undefined) ?? [])[0]);
          return given({
            earnings:
              date && date >= dayOf(now())
                ? given({
                    earnings_date: date,
                    date_status: earnings.isEarningsDateEstimate
                      ? "Yahoo's estimate, not the company's announcement"
                      : "not marked an estimate by Yahoo; markets board_meetings lists the dates companies announced",
                    eps_estimate: num(earnings.earningsAverage),
                    revenue_estimate: num(earnings.revenueAverage),
                  })
                : "no next date known",
            dividend: given({
              ex_date: day(part("summaryDetail").exDividendDate),
              rate_per_share: num(part("summaryDetail").dividendRate),
            }),
          });
        },
      },
      markets: { view },
      crossSections: {
        financials: async ({ sector, line, fiscalYear }, call) => {
          const wanted = LINES.find((one) => one.match.test(line.toLowerCase().trim()));
          if (!wanted)
            throw new DataError(
              "invalid",
              "screens here rank by Revenue, Net Profit, Operating Income, EBITDA, Profit Before Tax, Total Assets, Total Debt, Total Equity, Operating Cash Flow or Free Cash Flow",
              { source: NAME, retry: "change_request" },
            );
          const all = csvRows(await options.nse.document(CONSTITUENTS, call, 12 * HOUR));
          const members = all.filter((row) => GICS[row.Industry ?? ""] === sector && row.Symbol);
          const currencies = await reporting(
            members.map((row) => row.Symbol as string),
            call,
          );
          const foreign = [...currencies]
            .filter(([, currency]) => currency !== "INR")
            .map(([symbol]) => symbol);
          const rows: CrossSectionRow[] = [];
          const queue = [...members];
          let refused: DataError | undefined;
          const work = async () => {
            for (let row = queue.shift(); row && !refused; row = queue.shift()) {
              call?.signal?.throwIfAborted();
              const symbol = row.Symbol as string;
              const base = {
                ciks: [symbol],
                name: row["Company Name"] ?? symbol,
                symbols: [symbol],
                period_start: null,
                form: null,
                accession: null,
              };
              try {
                const years = await kept.get(`${symbol} ${wanted.module}`, 6 * HOUR, () =>
                  called(() =>
                    client.fundamentalsTimeSeries(
                      `${symbol}.NS`,
                      { period1: addDays(dayOf(now()), -6 * 365), type: "annual", module: wanted.module },
                      module(),
                    ),
                  ),
                );
                const year = years.find((one) => day(one.date)?.startsWith(`${fiscalYear}-`));
                const value =
                  wanted.fields.map((field) => numberOf(year?.[field])).find((one) => one !== null) ?? null;
                const currency = currencies.get(symbol) ?? null;
                rows.push({
                  ...base,
                  value,
                  // Some report in dollars (Infosys): their figures are not rupees and do not rank with them.
                  unit: currency,
                  unit_group: currency,
                  period_end: year ? day(year.date) : null,
                  derivation: "filed",
                  missing_because: value === null ? (year ? "line_not_reported" : "year_not_served") : null,
                });
              } catch (error) {
                if (!(error instanceof DataError)) throw error;
                if (error.kind === "rate_limited") refused = error;
                rows.push({
                  ...base,
                  value: null,
                  unit: null,
                  unit_group: null,
                  period_end: null,
                  derivation: null,
                  missing_because: error.kind === "no_data" ? "not_served" : "source_failed",
                });
              }
            }
          };
          await Promise.all(Array.from({ length: AT_ONCE }, work));
          if (refused && !rows.some((row) => row.value !== null)) throw refused;
          return {
            rows,
            pages: 1,
            complete: false,
            incomplete_because: `only the ${members.length} NIFTY 500 companies of this sector are read${foreign.length ? `; ${foreign.join(", ")} report in another currency and are not ranked with the rest` : ""}${refused ? ", and the source stopped answering part way" : ""}`,
            known_at: now().toISOString(),
          };
        },
      },
    },
  };
}
