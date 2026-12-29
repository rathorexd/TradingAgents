// SPDX-License-Identifier: Apache-2.0
/**
 * News for India: a company's exchange announcements from NSE, Google News in its Indian edition, and the
 * market feeds of The Economic Times, Mint and the RBI. Headlines and summaries only: the articles
 * themselves stay at their links. No feed states tone or impact, so those filters find nothing to go by.
 */
import type { Call, DataProvider, News } from "../capabilities.js";
import { DataError } from "../errors.js";
import { type Get, getter, Kept, type NseClient } from "./http.js";
import { listingOf } from "./listings.js";
import { announcements, companies } from "./nse.js";
import { type FeedItem, feedItems, instantOfNse } from "./parse.js";

const NAME = "Indian news feeds";
const FEEDS = {
  "The Economic Times": "https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms",
  Mint: "https://www.livemint.com/rss/markets",
  "Reserve Bank of India": "https://www.rbi.org.in/pressreleases_rss.xml",
} as const;
/** As much of an announcement's document as is shown. */
const DOCUMENT_CHARS = 12_000;
const WORLD = "global markets OR Wall Street OR Federal Reserve OR crude oil";

type Article = {
  id: string;
  title: string;
  publisher: string;
  url: string | null;
  published_at: string | null;
  summary: string | null;
};

const search = (query: string) =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-IN&gl=IN&ceid=IN:en`;

/** A short stable id for a link. */
function idOf(url: string): string {
  let hash = 5381n;
  for (const char of url) hash = (hash * 33n + BigInt(char.codePointAt(0) ?? 0)) & 0xffffffffffffffn;
  return hash.toString(36);
}

function article(item: FeedItem, publisher: string | null): Article {
  const by = item.source ?? publisher ?? "unknown publisher";
  const title = item.title.endsWith(` - ${by}`) ? item.title.slice(0, -by.length - 3) : item.title;
  // Google's description only repeats the headline.
  const summary =
    item.summary && !item.summary.startsWith(title.slice(0, 40)) ? item.summary.slice(0, 600) : null;
  return {
    id: `in-${idOf(item.link ?? item.title)}`,
    title,
    publisher: by,
    url: item.link,
    published_at: item.published,
    summary,
  };
}

export function newsProvider(options: {
  nse: NseClient;
  fetch?: typeof globalThis.fetch;
  now?: () => Date;
}): DataProvider {
  const get: Get = getter(NAME, options.fetch);
  const now = options.now ?? (() => new Date());
  const kept = new Kept();
  const seen = new Map<string, Article>();

  const feed = (url: string, publisher: string | null) =>
    kept.get(url, 3 * 60_000, async () =>
      feedItems(await (await get(url)).text()).map((item) => article(item, publisher)),
    );

  const ofCompany = async (
    key: string,
    window: { from: string; to: string },
    call?: Call,
  ): Promise<Article[]> => {
    const { symbol } = listingOf(key, NAME, ["XNSE", "XBOM"]);
    const rows = await announcements(options.nse, symbol, window, call);
    return rows.map((row) => ({
      id: `nse-${row.seq_id}`,
      title: `${row.sm_name ?? symbol}: ${row.desc ?? "announcement"}`,
      publisher: "NSE (company announcement)",
      url: typeof row.attchmntFile === "string" ? row.attchmntFile : null,
      published_at: instantOfNse(row.an_dt as string),
      summary: String(row.voiceSummary || row.attchmntText || "") || null,
    }));
  };

  const articles: NonNullable<DataProvider["capabilities"]["news"]>["articles"] = async (query, call) => {
    const { symbol, limit, after, topic, eventType } = query;
    const until = query.until ?? now().toISOString();
    const since = query.since ?? new Date(Date.parse(until) - (symbol ? 45 : 14) * 86_400_000).toISOString();
    const about = [query.query, topic?.replaceAll("_", " "), eventType?.replaceAll("_", " ")]
      .filter(Boolean)
      .join(" ");
    const span = `after:${since.slice(0, 10)} before:${new Date(Date.parse(until) + 86_400_000).toISOString().slice(0, 10)}`;
    const reads: Promise<Article[]>[] = [];
    if (symbol) {
      const { symbol: ticker } = listingOf(symbol, NAME, ["XNSE", "XBOM"]);
      const name = await companies(options.nse, call).then(
        (all) => all.find((one) => one.symbol === ticker)?.name,
        () => undefined,
      );
      const called = name?.replace(/\s+(limited|ltd\.?)$/i, "") ?? ticker;
      reads.push(feed(search(`"${called}" ${about || "share"} ${span}`), null));
      reads.push(ofCompany(symbol, { from: since.slice(0, 10), to: until.slice(0, 10) }, call));
    } else if (about) reads.push(feed(search(`${about} ${span}`), null));
    else {
      for (const [publisher, url] of Object.entries(FEEDS)) reads.push(feed(url, publisher));
      reads.push(
        feed(search(`(NIFTY OR Sensex OR RBI) ${span}`), null),
        feed(search(`(${WORLD}) ${span}`), null),
      );
    }
    const answers = await Promise.allSettled(reads);
    call?.signal?.throwIfAborted();
    const read = answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
    const failed = answers.find((answer) => answer.status === "rejected");
    if (failed?.status === "rejected" && answers.every((answer) => answer.status === "rejected"))
      throw failed.reason;
    const unique = new Map(read.map((one) => [one.id, one]));
    const dated = [...unique.values()]
      .filter((one) => one.published_at !== null && one.published_at >= since && one.published_at <= until)
      .sort((a, b) => (b.published_at as string).localeCompare(a.published_at as string));
    // On a busy day the press buries what the company itself told the exchange: every third is an announcement.
    const filed = dated.filter((one) => one.id.startsWith("nse-"));
    const press = dated.filter((one) => !one.id.startsWith("nse-"));
    const inWindow: Article[] = [];
    while (filed.length || press.length) inWindow.push(...press.splice(0, 2), ...filed.splice(0, 1));
    const at = Number(after ?? 0);
    const page = inWindow.slice(at, at + limit);
    for (const one of page) seen.set(one.id, one);
    return {
      articles: page.map(({ summary, ...one }) => ({
        ...one,
        time_kind: "published",
        annotations: { summary },
      })),
      next_cursor: at + limit < inWindow.length ? String(at + limit) : null,
    };
  };

  return {
    name: NAME,
    capabilities: {
      news: {
        articles,
        article: async (id: string, call?: Call) => {
          const one = seen.get(id);
          if (!one)
            throw new DataError(
              id.startsWith("in-") || id.startsWith("nse-") ? "no_data" : "unsupported",
              `${id} was not listed by news in this session`,
              {
                source: NAME,
              },
            );
          // An announcement's document says what its subject leaves out: an amount, the terms.
          const text =
            id.startsWith("nse-") && one.url?.toLowerCase().endsWith(".pdf")
              ? await options.nse.pdf(one.url, call).catch((error) => {
                  if (error instanceof DataError) return "";
                  throw error;
                })
              : "";
          return {
            id: one.id,
            title: one.title,
            publisher: one.publisher,
            url: one.url,
            published_at: one.published_at,
            time_kind: "published",
            available_at: null,
            annotations: {
              summary: text
                ? `The document as filed${text.length > DOCUMENT_CHARS ? ", its beginning" : ""}: ${text.slice(0, DOCUMENT_CHARS)}`
                : (one.summary ?? "The feed gives the headline only; the full text is at the link."),
            },
            topics: [],
            instruments: [],
            events: [],
            figures: [],
            quotations: [],
          };
        },
      } satisfies { [Method in keyof News]: unknown },
    },
  };
}
