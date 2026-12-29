// SPDX-License-Identifier: Apache-2.0
/**
 * NSE as a provider: quotes, results and announcements as filed, shareholding, insider trades, corporate
 * actions, the market's views and the list of companies, all from the exchange's own website. The site is
 * made for people, not programs: it may change or refuse, which reads as the source being unavailable.
 */
import { addDays, dayOf } from "../../contracts/index.js";
import type { Call, DataProvider, MarketView, MarketViewName, Quote } from "../capabilities.js";
import { DataError } from "../errors.js";
import type { NseClient } from "./http.js";
import { instrumentOf, type Listing, listingOf, REFERENCES } from "./listings.js";
import { optionChain } from "./options.js";
import {
  actionsOf,
  csvRows,
  dayOfNse,
  insiderTradesOf,
  instantOfNse,
  nseQueryDay,
  numberOf,
  shareholdingOf,
  statementOf,
} from "./parse.js";

const NAME = "NSE";
const HOUR = 3_600_000;
const ARCHIVES = "https://nsearchives.nseindia.com/content/equities";
const CRORE = 10_000_000;
/** The holders whose change over a quarter is told. */
const COMPARED =
  /^(Shareholding Of Promoter|Institutions (Domestic|Foreign)$|Mutual Funds|Insurance Companies|Resident Individual Shareholders Holding Nominal Share Capital Up)/i;
/** The most insider disclosures one call opens, newest first. */
const DISCLOSURES = 40;

type Row = Record<string, unknown>;
const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const unsupported = (what: string) => new DataError("unsupported", what, { source: NAME });
const none = (what: string) => new DataError("no_data", what, { source: NAME });
const encode = encodeURIComponent;

/** The listed companies and ETFs, by symbol. */
export async function companies(
  client: NseClient,
  call?: Call,
): Promise<{ symbol: string; name: string; type: string }[]> {
  const [shares, funds] = await Promise.allSettled([
    client.document(`${ARCHIVES}/EQUITY_L.csv`, call, 12 * HOUR),
    client.document(`${ARCHIVES}/eq_etfseclist.csv`, call, 12 * HOUR),
  ]);
  if (shares.status === "rejected") throw shares.reason;
  const listed = csvRows(shares.value).map((row) => ({
    symbol: row.SYMBOL ?? "",
    name: row["NAME OF COMPANY"] ?? "",
    type: "stock",
  }));
  const etfs =
    funds.status === "fulfilled"
      ? csvRows(funds.value).map((row) => ({
          symbol: row.Symbol ?? row.SYMBOL ?? "",
          name: row.SecurityName ?? row["Security Name"] ?? row.Underlying ?? "",
          type: "etf",
        }))
      : [];
  return [...listed, ...etfs].filter((one) => one.symbol);
}

type SymbolData = {
  equityResponse?: {
    metaData?: Row;
    tradeInfo?: Row;
    priceInfo?: Row;
    lastUpdateTime?: string;
    orderBook?: Row;
  }[];
};

async function quote(client: NseClient, key: string, call?: Call): Promise<Quote> {
  const listing = listingOf(key, NAME);
  const read = (series: string) =>
    client.json<SymbolData>(
      `NextApi/apiClient/GetQuoteApi?functionName=getSymbolData&marketType=N&series=${encode(series)}&symbol=${encode(listing.symbol)}`,
      call,
      5_000,
    );
  let answer: SymbolData;
  try {
    answer = await read("EQ");
  } catch (error) {
    if (!(error instanceof DataError) || error.kind !== "no_data") throw error;
    // Not in the main series: the symbol's own (BE, SM, ...), when it has one.
    const about = await client.json<{ activeSeries?: string[] }>(
      `NextApi/apiClient/GetQuoteApi?functionName=getMetaData&symbol=${encode(listing.symbol)}`,
      call,
      HOUR,
    );
    const series = about.activeSeries?.find((one) => one !== "EQ");
    if (!series) throw none(`NSE has no quote for ${listing.symbol}`);
    answer = await read(series);
  }
  const found = answer.equityResponse?.[0];
  const meta = found?.metaData ?? {};
  const trade = found?.tradeInfo ?? {};
  const range = found?.priceInfo ?? {};
  const price = numberOf(trade.lastPrice) ?? numberOf(found?.orderBook?.lastPrice);
  if (!price) throw none(`NSE has no quote for ${listing.symbol}`);
  const stamp = text(found?.lastUpdateTime) ?? text(trade.secwisedelposdate);
  const closed = numberOf(meta.closePrice);
  return {
    instrument: instrumentOf(listing, text(meta.companyName)),
    quote_kind: closed ? "last_close" : "last",
    price,
    price_basis: "as traded",
    price_time: instantOfNse(stamp),
    session_date: dayOfNse(stamp),
    previous_close: numberOf(meta.previousClose),
    change: numberOf(meta.change),
    change_percent: numberOf(meta.pChange),
    day: {
      open: numberOf(meta.open),
      high: numberOf(meta.dayHigh),
      low: numberOf(meta.dayLow),
      volume: numberOf(trade.totalTradedVolume),
      average_price: numberOf(meta.averagePrice),
      delivery_percent: numberOf(trade.deliveryToTradedQuantity),
      price_band: text(range.priceBand),
    },
    range_52w: { low: numberOf(range.yearLow), high: numberOf(range.yearHigh) },
    market_cap: numberOf(trade.totalMarketCap),
  };
}

// Results ----------------------------------------------------------------------------------------

type Result = {
  end: string;
  consolidated: boolean;
  audited: boolean;
  accepted: string | null;
  xbrl: string;
  id: string;
};

/** A company's results filings, newest period first: one per period, consolidated where the company files it. */
async function resultsOf(client: NseClient, symbol: string, call?: Call): Promise<Result[]> {
  const [integrated, older] = await Promise.allSettled([
    client.json<{ data?: Row[] }>(
      `integrated-filing-results?index=equities&symbol=${encode(symbol)}&period=Quarterly&type=${encode("Integrated Filing- Financials")}`,
      call,
      HOUR,
    ),
    client.json<Row[]>(
      `corporates-financial-results?index=equities&symbol=${encode(symbol)}&period=Quarterly`,
      call,
      HOUR,
    ),
  ]);
  if (integrated.status === "rejected") throw integrated.reason;
  const rows: (Row & { end: unknown; at: unknown })[] = [
    ...(integrated.value.data ?? []).map((row) => ({ ...row, end: row.qe_Date, at: row.broadcast_Date })),
    ...(older.status === "fulfilled" && Array.isArray(older.value) ? older.value : []).map((row) => ({
      ...row,
      end: row.toDate,
      at: row.broadCastDate,
    })),
  ];
  const best = new Map<string, Result>();
  for (const row of rows) {
    const end = dayOfNse(text(row.end));
    const url = text(row.xbrl);
    if (!end || !url?.endsWith(".xml")) continue;
    const one: Result = {
      end,
      consolidated: row.consolidated === "Consolidated",
      audited: row.audited === "Audited",
      accepted: instantOfNse(text(row.at)),
      xbrl: url,
      id: url.split("/").at(-1)?.replace(".xml", "") ?? url,
    };
    const held = best.get(end);
    // Consolidated first, then the latest filing (a revision).
    if (
      !held ||
      (one.consolidated && !held.consolidated) ||
      (one.consolidated === held.consolidated && (one.accepted ?? "") > (held.accepted ?? ""))
    )
      best.set(end, one);
  }
  return [...best.values()].sort((a, b) => b.end.localeCompare(a.end));
}

/** The most filings one call opens while it looks for the periods asked. */
const OPENED = 9;

// Market views -----------------------------------------------------------------------------------

type IndexRow = Row & { key: string; index: string };
type Indices = {
  data: IndexRow[];
  timestamp?: string;
};

const indexRow = (row: IndexRow) => ({
  instrument: row.index,
  price: numberOf(row.last),
  change: { absolute: numberOf(row.variation), percent: numberOf(row.percentChange) },
  change_30d_percent: numberOf(row.perChange30d),
  change_1y_percent: numberOf(row.perChange365d),
  pe: numberOf(row.pe),
  pb: numberOf(row.pb),
  dividend_yield: numberOf(row.dy),
  advances: numberOf(row.advances),
  declines: numberOf(row.declines),
});
const byChange =
  (field: "day" | "month") => (a: ReturnType<typeof indexRow>, b: ReturnType<typeof indexRow>) => {
    const of = (row: typeof a) =>
      (field === "day" ? row.change.percent : row.change_30d_percent) ?? Number.NEGATIVE_INFINITY;
    return of(b) - of(a);
  };

function viewOf(rows: Row[], summary: Row, through: string | null): MarketView {
  return { rows, summary, missing: [], coverage: null, through, stale: null, more: false };
}

const HEADLINE = [
  "NIFTY 50",
  "NIFTY BANK",
  "NIFTY NEXT 50",
  "NIFTY MIDCAP 100",
  "NIFTY SMALLCAP 100",
  "NIFTY 500",
  "INDIA VIX",
];

async function marketView(client: NseClient, view: MarketViewName, call?: Call): Promise<MarketView> {
  const indices = async () => {
    const answer = await client.json<Indices>("allIndices", call);
    return { answer, through: dayOfNse(answer.timestamp) };
  };
  switch (view) {
    case "equity_summary":
    case "indices": {
      const { answer, through } = await indices();
      // The index list's own totals count a share once for each index it is in: breadth is asked for apart.
      const breadth =
        view === "equity_summary"
          ? await client
              .json<{ data?: { snapshotCapitalMarket?: Row; fiftyTwoWeek?: Row; circuit?: Row } }>(
                "NextApi/apiClient?functionName=getMarketStatistics",
                call,
                60_000,
              )
              .then(
                (read) => read.data,
                (error) => {
                  if (error instanceof DataError) return undefined;
                  throw error;
                },
              )
          : undefined;
      const count = breadth?.snapshotCapitalMarket;
      const rows = answer.data.filter((row) =>
        view === "indices" ? /BROAD|DERIVATIVES/.test(row.key) : HEADLINE.includes(row.index),
      );
      return viewOf(
        rows.map(indexRow),
        view === "indices"
          ? {}
          : {
              exchange: "NSE",
              advances: numberOf(count?.advances),
              declines: numberOf(count?.declines),
              unchanged: numberOf(count?.unchange),
              at_52_week_high: numberOf(breadth?.fiftyTwoWeek?.high),
              at_52_week_low: numberOf(breadth?.fiftyTwoWeek?.low),
              at_upper_circuit: numberOf(breadth?.circuit?.upper),
              at_lower_circuit: numberOf(breadth?.circuit?.lower),
            },
        through,
      );
    }
    case "sectors":
    case "sector_rotation": {
      const { answer, through } = await indices();
      const rows = answer.data.filter((row) => row.key === "SECTORAL INDICES").map(indexRow);
      return viewOf(
        rows.sort(byChange(view === "sectors" ? "day" : "month")),
        { ranked_by: view === "sectors" ? "change on the day" : "change over 30 days" },
        through,
      );
    }
    case "volatility": {
      const { answer, through } = await indices();
      const vix = answer.data.find((row) => row.index === "INDIA VIX");
      if (!vix) throw none("NSE gives no India VIX now");
      const { price, change, change_30d_percent, change_1y_percent } = indexRow(vix);
      return viewOf(
        [],
        {
          spot: { price, change },
          change_30d_percent,
          change_1y_percent,
          index: "India VIX (NIFTY 50 options, 30 days)",
        },
        through,
      );
    }
    case "gainers":
    case "losers": {
      const answer = await client.json<Record<string, { data?: Row[]; timestamp?: string }>>(
        `live-analysis-variations?index=${view === "gainers" ? "gainers" : "loosers"}`,
        call,
      );
      const group = answer.SecGtr20;
      if (!group?.data) throw none(`NSE gives no ${view} now`);
      return viewOf(
        group.data.map((row) => ({
          instrument: `XNSE:${row.symbol}`,
          price: numberOf(row.ltp),
          change: {
            absolute: Number(((numberOf(row.ltp) ?? 0) - (numberOf(row.prev_price) ?? 0)).toFixed(2)),
            percent: numberOf(row.perChange),
          },
          volume: row.trade_quantity,
          turnover: row.turnover,
        })),
        {
          universe: "NSE securities priced above Rs 20",
          nifty_50: (answer.NIFTY?.data ?? []).slice(0, 5).map((row) => `${row.symbol} ${row.perChange}%`),
        },
        dayOfNse(group.timestamp),
      );
    }
    case "most_active": {
      const answer = await client.json<{ data?: Row[]; timestamp?: string }>(
        "live-analysis-most-active-securities?index=value",
        call,
      );
      return viewOf(
        (answer.data ?? []).map((row) => ({
          instrument: `XNSE:${row.symbol}`,
          price: numberOf(row.lastPrice),
          change: { absolute: numberOf(row.change), percent: numberOf(row.pChange) },
          turnover_inr: numberOf(row.totalTradedValuecsv),
        })),
        { ranked_by: "value traded" },
        dayOfNse(answer.timestamp),
      );
    }
    case "institutional_flows": {
      const rows = await client.json<Row[]>("fiidiiTradeReact", call, 10 * 60_000);
      return viewOf(
        rows.map((row) => ({
          category: row.category === "DII" ? "Domestic institutions (DII)" : "Foreign institutions (FII/FPI)",
          date: dayOfNse(text(row.date)),
          bought: numberOf(row.buyValue),
          sold: numberOf(row.sellValue),
          net: numberOf(row.netValue),
        })),
        { unit: "INR crore", market: "cash market, provisional", rupees_per_crore: CRORE },
        dayOfNse(text(rows[0]?.date)),
      );
    }
    case "large_deals": {
      const answer = await client.json<Record<string, unknown>>(
        "snapshot-capital-market-largedeal",
        call,
        10 * 60_000,
      );
      const deals = (name: string, kind: string) =>
        ((answer[name] as Row[] | undefined) ?? []).map((row) => ({
          kind,
          instrument: `XNSE:${row.symbol}`,
          client: row.clientName,
          side: row.buySell,
          shares: numberOf(row.qty),
          price: numberOf(row.watp),
          value_inr: Math.round((numberOf(row.qty) ?? 0) * (numberOf(row.watp) ?? 0)),
        }));
      const rows = [...deals("BLOCK_DEALS_DATA", "block"), ...deals("BULK_DEALS_DATA", "bulk")];
      return viewOf(
        rows.sort((a, b) => b.value_inr - a.value_inr),
        {
          rows: rows.length,
          ranked_by: "value",
          note: "a deal can be in both lists, block and bulk: identical rows of the two are one deal",
        },
        dayOfNse(text(answer.as_on_date)),
      );
    }
    case "board_meetings": {
      const rows = await client.json<Row[]>("event-calendar?index=equities", call, HOUR);
      return viewOf(
        rows.map((row) => ({
          instrument: `XNSE:${row.symbol}`,
          company: row.company,
          date: dayOfNse(text(row.date)),
          purpose: row.purpose,
        })),
        { meetings: rows.length },
        null,
      );
    }
    default:
      throw unsupported(`NSE has no ${view.replaceAll("_", " ")} view`);
  }
}

// Search -----------------------------------------------------------------------------------------

const flat = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9&]+/g, " ")
    .trim();

/** How well a query fits: its symbol, the start of its name, or every word of the query in it; 0 is not at all. */
function fit(query: string, symbol: string, name: string): number {
  const [q, s, n] = [flat(query), flat(symbol), flat(name)];
  if (q === s || q === n) return 4;
  if (n.startsWith(`${q} `)) return 3;
  if (s.startsWith(q) || n.startsWith(q)) return 2;
  return q.split(" ").every((word) => n.includes(word)) ? 1 : 0;
}

export function nseProvider(client: NseClient, now: () => Date = () => new Date()): DataProvider {
  /** The first of the company's names a source row gives. */
  const described = (listing: Listing, name: unknown) => instrumentOf(listing, text(name));
  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: (key, call) => quote(client, key, call),
        many: async (keys, call) => {
          const answers = await Promise.allSettled(keys.map((key) => quote(client, key, call)));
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
      statements: {
        statement: async (key, { statement, periodType, limit, after }, call) => {
          const listing = listingOf(key, NAME);
          const filed = await resultsOf(client, listing.symbol, call);
          const left = filed.filter((one) => !after || one.end < after);
          // A year's figures come with its last quarter, which is audited.
          const candidates = periodType === "annual" ? left.filter((one) => one.audited) : left;
          const periods: { period_end: string; lines: object[] }[] = [];
          let opened = 0;
          for (const one of candidates) {
            if (periods.length === limit || opened === OPENED) break;
            opened++;
            const found = statementOf(await client.document(one.xbrl, call), statement, periodType);
            if (!found) continue;
            const form = [
              one.consolidated ? "consolidated results" : "standalone results (no consolidated ones filed)",
              one.audited ? "audited" : "unaudited",
              ...(found.zeros ? [`${found.zeros} lines filed as zero left out`] : []),
            ].join(", ");
            const source = {
              accession: one.id,
              form,
              accepted_at: one.accepted,
              cik: listing.symbol,
              predecessor: false,
            };
            periods.push({
              period_end: found.end,
              lines: found.lines.map((line) => ({ ...line, period_start: found.start, sources: [source] })),
            });
          }
          if (!periods.length && !after)
            throw unsupported(
              `NSE holds no ${statement.replaceAll("_", " ")} for ${listing.symbol} in readable form`,
            );
          const oldest = periods.at(-1)?.period_end;
          return {
            instrument: described(listing, null),
            periods: periods as never,
            succession: { registrants: [{ cik: listing.symbol, complete: true }], stop: null },
            next_cursor: oldest && candidates.some((one) => one.end < oldest) ? oldest : null,
          };
        },
      },
      filings: {
        list: async (key, { limit, forms, after }, call) => {
          const listing = listingOf(key, NAME);
          const rows = await announcements(
            client,
            listing.symbol,
            { from: addDays(dayOf(now()), -365), to: dayOf(now()) },
            call,
          );
          const wanted = rows.filter(
            (row) =>
              !forms?.length ||
              forms.some((form) => String(row.desc).toUpperCase().includes(form.toUpperCase())),
          );
          const from = Number(after ?? 0);
          return {
            instrument: described(listing, rows[0]?.sm_name),
            succession: { registrants: [{ cik: listing.symbol, complete: true }], stop: null },
            data: wanted.slice(from, from + limit).map((row) => ({
              form: String(row.desc ?? "Announcement"),
              accession: String(row.seq_id),
              cik: listing.symbol,
              predecessor: false,
              filed: dayOfNse(text(row.an_dt)),
              accepted_at: instantOfNse(text(row.an_dt)),
              report_date: null,
              url: text(row.attchmntFile),
              sections: [],
            })),
            next_cursor: from + limit < wanted.length ? String(from + limit) : null,
          };
        },
      },
      ownership: {
        transactions: async (key, { limit, start, end, codes, after }, call) => {
          const listing = listingOf(key, NAME);
          const to = end ?? dayOf(now());
          const from = start ?? addDays(to, -365);
          const answer = await client.json<{ data?: Row[] }>(
            `corporates-pit?index=equities&symbol=${encode(listing.symbol)}&from_date=${nseQueryDay(from)}&to_date=${nseQueryDay(to)}`,
            call,
            HOUR,
          );
          // NSE stopped adding to that list in May 2026: later disclosures are in this one, a document each.
          const listed = await client.json<{ data?: Row[] } | Row[]>(
            `corporates-pit-gg?index=equities&symbol=${encode(listing.symbol)}&from_date=${nseQueryDay(from)}&to_date=${nseQueryDay(to)}`,
            call,
            HOUR,
          );
          const filings = Array.isArray(listed) ? listed : (listed.data ?? []);
          const revised = new Set(filings.map((row) => text(row.prevAppId)).filter(Boolean));
          const current = filings.filter((row) => !revised.has(text(row.appId)) && text(row.xmlFileName));
          const read = await Promise.allSettled(
            current.slice(0, DISCLOSURES).map(async (row) => ({
              row,
              trades: insiderTradesOf(await client.document(String(row.xmlFileName), call, 24 * HOUR)),
            })),
          );
          const unread =
            current.length -
            read.filter((one) => one.status === "fulfilled" && one.value.trades.length).length;
          const recent = read.flatMap((one) =>
            one.status === "fulfilled"
              ? one.value.trades.map((trade) => ({
                  ...trade,
                  id: `gg-${one.value.row.appId}`,
                  rule: "7(2)",
                  filed: text(one.value.row.broadcastDateTime),
                }))
              : [],
          );
          const earlier = (answer.data ?? []).map((row) => ({
            person: text(row.acqName) ?? "not named",
            category: text(row.personCategory),
            side: text(row.tdpTransactionType),
            mode: text(row.acqMode),
            security: text(row.secType),
            shares: numberOf(row.secAcq),
            value: numberOf(row.secVal),
            before: numberOf(row.befAcqSharesNo),
            after: numberOf(row.afterAcqSharesNo),
            date: dayOfNse(text(row.acqtoDt)) ?? dayOfNse(text(row.date)),
            id: String(row.did ?? row.pid),
            rule: text(row.anex) ?? "",
            filed: text(row.date),
          }));
          const trades = [...recent, ...earlier]
            .map((one) => {
              const sold = /sell|sale|dispos/i.test(one.side ?? "");
              const bought = /buy|purchase|acqui/i.test(one.side ?? "");
              const mode = /^market (purchase|sale)/i.exec(one.mode ?? "")?.[1]?.toLowerCase();
              // Some filers state a side and a mode that contradict each other: the holding before and after settles
              // it when the difference is the trade.
              const contrary = (mode === "sale" && bought) || (mode === "purchase" && sold);
              const moved = (one.after ?? 0) - (one.before ?? 0);
              const settled = one.shares !== null && one.shares > 0 && Math.abs(moved) === one.shares;
              const clash = contrary && !settled;
              const disposed = contrary ? settled && moved < 0 : sold;
              const acquired = contrary ? settled && moved > 0 : bought;
              const market = mode !== undefined;
              return {
                filing: {
                  accession: one.id,
                  form: `SEBI PIT ${one.rule}`.trim(),
                  accepted_at: instantOfNse(one.filed),
                  owners: [{ name: one.person, officer_title: one.category }],
                },
                trade: {
                  accession: one.id,
                  transaction_date: one.date,
                  // Filers mix up the two market modes: the side stated is the one to go by.
                  code: market && disposed ? "S" : market && acquired ? "P" : null,
                  shares: one.shares,
                  security_title: `${one.security ?? "securities"} (${clash ? `filed as "${one.side}" by "${one.mode}", which contradict` : market ? "on the market" : (one.mode ?? "mode not stated")})`,
                  price: one.shares && one.value ? Number((one.value / one.shares).toFixed(2)) : null,
                  acquired_disposed: disposed ? "D" : acquired ? "A" : null,
                  owned_following: one.after,
                },
              };
            })
            .filter(({ trade }) => !codes?.length || (trade.code !== null && codes.includes(trade.code)))
            .sort((a, b) => (b.trade.transaction_date ?? "").localeCompare(a.trade.transaction_date ?? ""));
          const at = Number(after ?? 0);
          const page = trades.slice(at, at + limit);
          return {
            instrument: described(listing, answer.data?.[0]?.company ?? filings[0]?.companyName),
            filings: page.map((one) => one.filing),
            coverage: {
              from,
              through: to,
              complete: false,
              complete_reason: `trades the exchanges report automatically (system-driven disclosures, which since 2026 hold most promoter and director trades on the market) are not in this list, so an empty or short list does not mean insiders did not trade: search news for promoter buying or selling, and compare promoter holdings by quarter${unread ? `; ${unread} disclosures could not be read` : ""}`,
            },
            data: page.map((one) => one.trade),
            next_cursor: at + limit < trades.length ? String(at + limit) : null,
          };
        },
        holders: async (key, { limit, quarter, after }, call) => {
          const listing = listingOf(key, NAME);
          const rows = await client.json<Row[]>(
            `corporate-share-holdings-master?index=equities&symbol=${encode(listing.symbol)}`,
            call,
            HOUR,
          );
          const filed = rows.flatMap((row) => {
            const end = dayOfNse(text(row.date));
            const url = text(row.xbrl);
            return end && url?.endsWith(".xml") ? [{ end, url, row }] : [];
          });
          const chosen = quarter ? filed.find((one) => one.end === quarter) : filed[0];
          if (!chosen)
            throw none(
              `NSE has no shareholding pattern of ${listing.symbol}${quarter ? ` for ${quarter}` : ""}`,
            );
          const holdings = shareholdingOf(await client.document(chosen.url, call));
          const ordered = [
            ...holdings.filter((one) => one.kind === "category"),
            ...holdings.filter((one) => one.kind === "named"),
          ].sort((a, b) => (a.kind === b.kind ? b.percent - a.percent : a.kind === "category" ? -1 : 1));
          // What the large holders did since the quarter before, which one quarter alone does not show.
          const before = filed[filed.indexOf(chosen) + 1];
          const past = before
            ? await client.document(before.url, call).then(shareholdingOf, (error) => {
                if (error instanceof DataError) return [];
                throw error;
              })
            : [];
          const moves = holdings.flatMap((one) => {
            const then = past.find((other) => other.kind === "category" && other.holder === one.holder);
            return one.kind === "category" && then && COMPARED.test(one.holder)
              ? [`${one.holder} ${then.percent}% to ${one.percent}%`]
              : [];
          });
          const at = Number(after ?? 0);
          return {
            instrument: described(listing, chosen.row.name),
            quarter: chosen.end,
            complete: true,
            quarters: filed.slice(0, 8).map((one) => one.end),
            caveats: [
              `promoters ${chosen.row.pr_and_prgrp}%, public ${chosen.row.public_val}%; quarters before: ${
                filed
                  .slice(1, 5)
                  .map((one) => `${one.end} promoters ${one.row.pr_and_prgrp}%`)
                  .join(", ") || "none"
              }`,
              ...(moves.length ? [`change from ${before?.end}: ${moves.join("; ")}`] : []),
              "categories contain one another (Institutions Domestic holds Mutual Funds), so their percentages do not add up; holders named have at least 1%",
            ],
            holders: ordered.slice(at, at + limit).map((one) => ({
              manager: one.kind === "category" ? `[category] ${one.holder}` : one.holder,
              filed: dayOfNse(text(chosen.row.broadcastDate)),
              form: "SHP",
              value: one.percent,
              value_unit: "percent of shares",
              shares: one.shares,
              shares_type: "SH",
              put_call: null,
              discretion: null,
              accession: String(chosen.row.recordId ?? ""),
            })),
            next_cursor: at + limit < ordered.length ? String(at + limit) : null,
          };
        },
      },
      options: { chain: (underlying, query, call) => optionChain(client, underlying, query, call) },
      corporateActions: {
        list: async (key, call) => {
          const listing = listingOf(key, NAME);
          const rows = await client.json<Row[]>(
            `corporates-corporateActions?index=equities&symbol=${encode(listing.symbol)}`,
            call,
            HOUR,
          );
          const actions = rows.flatMap((row) => {
            const ex = dayOfNse(text(row.exDate));
            return ex ? actionsOf(String(row.subject ?? "")).map((action) => ({ ex, ...action })) : [];
          });
          const splits = actions.filter((one) => one.type === "split" && one.value);
          return {
            instrument: described(listing, rows[0]?.comp),
            actions: actions.map((one) => {
              // Cash is stated per share as shares are now: after the splits and bonuses since.
              const factor = splits
                .filter((split) => split.ex > one.ex)
                .reduce((product, split) => product * (split.value as number), 1);
              const cash = one.type === "dividend" && one.value !== null;
              return {
                ex_date: one.ex,
                action_type: one.type,
                value: cash ? Number(((one.value as number) / factor).toFixed(4)) : one.value,
                unit: one.unit,
                revised: false,
              };
            }),
            through: dayOf(now()),
            stale: false,
          };
        },
      },
      instruments: {
        search: async (query, kind, call) => {
          const references = REFERENCES.filter((one) => !kind || one.key.startsWith(`${kind}:`)).map(
            (one) => ({
              key: one.key,
              name: one.name,
              type: one.type,
              fit: fit(query, one.key.split(/[.:]/).at(-1) ?? "", one.name),
              serves: (one.type === "fx"
                ? ["quotes", "priceHistory"]
                : ["quotes", "priceHistory", "technicals"]) as never,
            }),
          );
          const listed =
            !kind || kind === "security"
              ? (await companies(client, call)).map((one) => ({
                  key: `XNSE:${one.symbol}`,
                  name: one.name,
                  type: one.type,
                  fit: fit(query, one.symbol, one.name),
                  serves: (one.type === "etf"
                    ? ["quotes", "priceHistory", "technicals"]
                    : [
                        "quotes",
                        "priceHistory",
                        "technicals",
                        "profiles",
                        "statements",
                        "filings",
                        "ownership",
                        "corporateActions",
                      ]) as never,
                }))
              : [];
          return [...references, ...listed]
            .filter((one) => one.fit > 0)
            .sort((a, b) => b.fit - a.fit || a.name.length - b.name.length)
            .slice(0, 12)
            .map(({ fit: _, ...match }) => match);
        },
      },
      markets: { view: (view, call) => marketView(client, view, call) },
    },
  };
}

/** A company's announcements between two days, newest first. */
export function announcements(
  client: NseClient,
  symbol: string,
  window: { from: string; to: string },
  call?: Call,
): Promise<Row[]> {
  return client.json<Row[]>(
    `corporate-announcements?index=equities&symbol=${encode(symbol)}&from_date=${nseQueryDay(window.from)}&to_date=${nseQueryDay(window.to)}`,
    call,
    5 * 60_000,
  );
}
