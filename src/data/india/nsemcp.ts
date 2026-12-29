// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * NSE's own MCP servers, read directly over HTTP (they need no key): official daily prices from the bhavcopy,
 * adjusted here for splits and bonus issues by NSE's own factors, and the cash market's live quotes, which NSE
 * refreshes each minute. For research and paper trading; NSE states its data is not investment advice.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { DataError } from "../errors.js";

const SERVERS = {
  bhavcopy: "https://mcp.nseindia.in/bhavcopy/cm/mcp",
  market: "https://mcp.nseindia.in/cmmkt/mcp",
} as const;
const NAME = "NSE MCP";
const TIMEOUT_MS = 20_000;
/** The series a share trades in on the main board, the usual one first. */
const SERIES = ["EQ", "BE", "BZ"];
/** The most three-month pages read for one share: ten years. */
const PAGES = 40;

export type OfficialBar = {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};
type RawBar = OfficialBar & { series: string };
type Adjustment = { ex: string; factor: number };
type Kept = { through: string; from: string; bars: OfficialBar[]; adjustments: Adjustment[] };
export type LiveQuote = {
  symbol: string;
  series: string;
  price: number;
  /** When NSE stamped it, as an instant. */
  at: string | null;
  open: number | null;
  high: number | null;
  low: number | null;
  volume: number | null;
};

/** Whether NSE's live quotes are to be used (one request for one share): they are, unless TRADINGAGENTS_NSE_MCP is "off". */
export const officialWanted = (): boolean =>
  !/^(off|0|false|no)$/i.test(process.env.TRADINGAGENTS_NSE_MCP ?? "");
/**
 * Whether NSE's daily prices are to be used for the swing rules: only when TRADINGAGENTS_NSE_DAILY is "on". A list
 * of 200 shares over five years is some 4,000 requests the first time, and NSE refuses an address that sends them
 * fast, its website too; so they go one at a time, slowly, and what was read is kept.
 */
export const officialDailyWanted = (): boolean =>
  officialWanted() && /^(on|1|true|yes)$/i.test(process.env.TRADINGAGENTS_NSE_DAILY ?? "");

/** After NSE refuses a request, none is sent for this long. */
const REFUSED_MS = 30 * 60_000;
/** One request at a time for the whole program, this far apart. */
const GAP_MS = 350;
let line: Promise<unknown> = Promise.resolve();
let refusedUntil = 0;

/** `bars` as shares are now: prices before each ex-date scaled by its factor, volumes the other way. */
export function adjusted(bars: readonly OfficialBar[], adjustments: readonly Adjustment[]): OfficialBar[] {
  const real = adjustments.filter((one) => one.factor > 0 && one.factor !== 1);
  if (!real.length) return [...bars];
  return bars.map((bar) => {
    const factor = real.reduce((product, one) => (bar.date < one.ex ? product * one.factor : product), 1);
    if (factor === 1) return bar;
    const scaled = (value: number) => Math.round(value * factor * 100) / 100;
    return {
      date: bar.date,
      open: scaled(bar.open),
      high: scaled(bar.high),
      low: scaled(bar.low),
      close: scaled(bar.close),
      volume: Math.round(bar.volume / factor),
    };
  });
}

/** "2026-12-24 16:00:28" in India as an instant. */
const instantOf = (stamp: unknown): string | null => {
  const found = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(stamp ?? ""));
  return found ? new Date(`${found[1]}T${found[2]}+05:30`).toISOString() : null;
};
const number = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

export class NseMcp {
  private next = 1;
  constructor(
    private readonly fetchImpl: typeof globalThis.fetch = globalThis.fetch,
    /** A directory where each share's official history is kept between runs; none without it. */
    private readonly cacheDir?: string,
    /** Milliseconds between requests; a test has none. */
    private readonly gapMs = GAP_MS,
  ) {}

  /** One tool of one server, its answer read as JSON. */
  call<T>(server: keyof typeof SERVERS, tool: string, args: Record<string, unknown>): Promise<T> {
    // In turn, and spaced: NSE refuses an address that asks fast.
    const mine = line.then(async () => {
      if (this.gapMs) await new Promise((resolve) => setTimeout(resolve, this.gapMs));
      return this.send<T>(server, tool, args);
    });
    line = mine.catch(() => undefined);
    return mine;
  }

  private async send<T>(
    server: keyof typeof SERVERS,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    if (this.gapMs && Date.now() < refusedUntil)
      throw new DataError("rate_limited", `${NAME} refused this address; not asking again for a while`, {
        source: NAME,
        retryAfterMs: refusedUntil - Date.now(),
      });
    let response: Response;
    try {
      response = await this.fetchImpl(SERVERS[server], {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: this.next++,
          method: "tools/call",
          params: { name: tool, arguments: args },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new DataError("unavailable", `${NAME} could not be reached (${(error as Error).message})`, {
        source: NAME,
      });
    }
    if (response.status === 403 || response.status === 429) refusedUntil = Date.now() + REFUSED_MS;
    if (!response.ok)
      throw new DataError(
        response.status === 429 || response.status === 403 ? "rate_limited" : "unavailable",
        `${NAME} answered ${response.status}`,
        {
          source: NAME,
          status: response.status,
        },
      );
    try {
      const body = (await response.json()) as {
        error?: { message?: string };
        result?: { isError?: boolean; content?: { text?: string }[] };
      };
      const text = body.result?.content?.[0]?.text;
      if (body.error || body.result?.isError || !text)
        throw new DataError(
          "no_data",
          `${NAME}: ${body.error?.message ?? text ?? "no answer"}`.slice(0, 200),
          {
            source: NAME,
          },
        );
      const answer = JSON.parse(text) as T & { error?: string };
      if (answer && typeof answer === "object" && typeof answer.error === "string")
        throw new DataError("no_data", `${NAME}: ${answer.error}`.slice(0, 200), { source: NAME });
      return answer;
    } catch (error) {
      if (error instanceof DataError) throw error;
      throw new DataError("unavailable", `${NAME} answered in a form that could not be read`, {
        source: NAME,
      });
    }
  }

  /** The bhavcopy's rows of `symbol` from `from` on, oldest first, not adjusted; newer than `after` only, when given. */
  private async rows(symbol: string, from: string, after?: string): Promise<OfficialBar[]> {
    const found = new Map<string, RawBar>();
    let end = "today";
    for (let page = 0; page < PAGES; page++) {
      const read = await this.call<{
        data?: Record<string, unknown>[];
        next_end_date?: string;
        from_date?: string;
      }>("bhavcopy", "get_stock_history", { symbol, months: 3, endDate: end });
      for (const row of read.data ?? []) {
        const [date, series] = [String(row.date ?? ""), String(row.series ?? "")];
        const [open, high, low, close] = [
          number(row.open),
          number(row.high),
          number(row.low),
          number(row.close),
        ];
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !SERIES.includes(series) || !open || !high || !low || !close)
          continue;
        const held = found.get(date);
        if (held && SERIES.indexOf(held.series) <= SERIES.indexOf(series)) continue;
        found.set(date, { date, series, open, high, low, close, volume: number(row.volume) ?? 0 });
      }
      const reached = read.from_date ?? "";
      if (!read.data?.length || !read.next_end_date || reached <= from || (after && reached <= after)) break;
      end = read.next_end_date;
    }
    return [...found.values()]
      .filter((one) => one.date >= from && (!after || one.date > after))
      .sort((a, b) => a.date.localeCompare(b.date))
      .map(({ series: _series, ...bar }) => bar);
  }

  private async adjustments(symbol: string, from: string, to: string): Promise<Adjustment[]> {
    const read = await this.call<{ actions?: { exDate?: string; adjustmentFactor?: number }[] }>(
      "bhavcopy",
      "get_corporate_actions",
      { symbol, fromDate: from, toDate: to },
    );
    return (read.actions ?? []).flatMap((one) =>
      one.exDate && typeof one.adjustmentFactor === "number" && one.adjustmentFactor !== 1
        ? [{ ex: one.exDate, factor: one.adjustmentFactor }]
        : [],
    );
  }

  /**
   * The official daily prices of `symbol` from `from` through `through` (the last session that has ended), as shares
   * are now. What was read on an earlier day is kept, so that only the days since are asked for.
   */
  async daily(symbol: string, from: string, through: string): Promise<OfficialBar[]> {
    const file = this.cacheDir
      ? join(this.cacheDir, `${symbol.replace(/[^A-Z0-9&_-]/gi, "_")}.json`)
      : undefined;
    let kept: Kept | undefined;
    if (file)
      kept = await fs.readFile(file, "utf8").then(
        (text) => JSON.parse(text) as Kept,
        () => undefined,
      );
    if (!kept || kept.from > from || !kept.bars.length) {
      kept = { through: "", from, bars: await this.rows(symbol, from), adjustments: [] };
    } else if (kept.through < through) {
      const last = kept.bars.at(-1)?.date as string;
      kept.bars.push(...(await this.rows(symbol, last, last)));
    }
    if (kept.through < through) {
      kept.adjustments = await this.adjustments(symbol, kept.from, through);
      kept.through = through;
      if (file) {
        await fs.mkdir(this.cacheDir as string, { recursive: true });
        await fs.writeFile(file, JSON.stringify(kept));
      }
    }
    if (!kept.bars.length)
      throw new DataError("no_data", `${NAME} has no daily prices of ${symbol}`, { source: NAME });
    return adjusted(
      kept.bars.filter((one) => one.date >= from && one.date <= through),
      kept.adjustments,
    );
  }

  /** The live quote of a share on NSE's cash market. */
  async quote(symbol: string): Promise<LiveQuote> {
    const read = await this.call<{ stock?: Record<string, unknown> }>("market", "cm_get_stock_quote", {
      symbol,
    });
    const stock = read.stock;
    const price = number(stock?.lastTradedPrice);
    if (!stock || !price)
      throw new DataError("no_data", `${NAME} has no live price of ${symbol}`, { source: NAME });
    return {
      symbol,
      series: String(stock.series ?? ""),
      price,
      at: instantOf(stock.latestTimestamp),
      open: number(stock.openPrice),
      high: number(stock.highPrice),
      low: number(stock.lowPrice),
      volume: number(stock.volume),
    };
  }
}
