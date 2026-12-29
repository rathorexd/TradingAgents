// SPDX-License-Identifier: Apache-2.0
/**
 * Where the paper account gets its prices: Upstox when the user has given its access token (its usage policy allows
 * one's own paper trading), else NSE's live-market server, NSE's website and Yahoo. Never Kite: Zerodha restricts paper
 * trading on Kite Connect's live data, so its quotes are for research only.
 */

import { homeDir } from "../config/paths.js";
import { HOME_BENCHMARK } from "../contracts/market.js";
import { type Contract, contractKey, contractOf, isOption } from "../contracts/option.js";
import type { DataProvider, Quote } from "../data/capabilities.js";
import { DataError } from "../data/errors.js";
import { NseClient } from "../data/india/http.js";
import { nseProvider } from "../data/india/nse.js";
import { NseMcp, officialWanted } from "../data/india/nsemcp.js";
import { contractDays, contractTicks, optionChain } from "../data/india/options.js";
import { dayOfNse } from "../data/india/parse.js";
import { Upstox } from "../data/india/upstox.js";
import { yahooIndiaProvider } from "../data/india/yahoo.js";
import type { Bar } from "./fills.js";
import { closesOn, indianDay, opensOn } from "./session.js";

export type Price = {
  price: number;
  at: string | null;
  day: string | null;
  name: string;
  /** For an option: what it can be sold and bought at, null when no one is there, and the units in its lot. */
  option?: { bid: number | null; ask: number | null; lot: number };
};
export type Action = { ex: string; type: string; value: number | null };
export interface PaperMarket {
  price(key: string): Promise<Price>;
  /** The bars that began at or after `from` and have ended, oldest first. */
  bars(key: string, from: string): Promise<Bar[]>;
  /** Corporate actions, newest first. */
  actions(key: string): Promise<Action[]>;
  /** The final settlement price of an expired option's underlying; null until the exchange has given it. */
  settlement(key: string): Promise<number | null>;
  holidays(): Promise<ReadonlySet<string>>;
  benchmark(): Promise<number | null>;
}

const DAY_MS = 86_400_000;
/** Yahoo keeps 15-minute bars for 60 days; hourly ones cover an account left alone for longer. */
const FINE_DAYS = 55;
const PAGES = 40;
/** NSE's live-market server refreshes each minute: a price of its older than this is passed over for the other sources. */
const LIVE_MS = 5 * 60_000;

export function indianMarket(
  options: {
    fetch?: typeof globalThis.fetch;
    now?: () => Date;
    /** Given a fetch of its own (a test), NSE's live-market server is used only when handed in here. */
    official?: NseMcp | null;
    /** Upstox, likewise; by default it is used when its token is there. */
    upstox?: Upstox | null;
  } = {},
): PaperMarket {
  const official =
    options.official !== undefined
      ? options.official
      : options.fetch || !officialWanted()
        ? null
        : new NseMcp();
  const upstox =
    options.upstox !== undefined ? options.upstox : options.fetch ? null : new Upstox({ home: homeDir() });
  const now = options.now ?? (() => new Date());
  const nse = new NseClient(options.fetch);
  const exchange = nseProvider(nse, now).capabilities;
  const yahoo = yahooIndiaProvider({
    nse,
    now,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  }).capabilities;
  const quoteOf = async (key: string): Promise<Quote> => {
    let live: Quote | undefined;
    if (official && key.startsWith("XNSE:")) {
      try {
        const read = await official.quote(key.slice(5));
        live = { price: read.price, price_time: read.at, instrument: { key, name: read.symbol } };
        if (read.at && now().getTime() - Date.parse(read.at) < LIVE_MS) return live;
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
      }
    }
    const sources = [exchange.quotes, yahoo.quotes].filter(
      (one): one is NonNullable<DataProvider["capabilities"]["quotes"]> => Boolean(one),
    );
    let failed: unknown;
    for (const source of sources) {
      try {
        const quote = await source.quote?.(key);
        if (quote?.price) return quote;
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        failed ??= error;
      }
    }
    // The others failed: the live server's price stands, old as it is.
    if (live) return live;
    throw failed ?? new DataError("no_data", `no price for ${key}`, { source: "NSE" });
  };
  return {
    async price(key) {
      const contract = contractOf(key);
      if (upstox && (contract || key.startsWith("XNSE:")) && (await upstox.available())) {
        try {
          return await upstoxPrice(upstox, key, contract);
        } catch (error) {
          // The other sources answer when Upstox cannot.
          if (!(error instanceof DataError)) throw error;
        }
      }
      if (contract) return optionPrice(nse, contract);
      const quote = await quoteOf(key);
      return {
        price: quote.price as number,
        at: quote.price_time ?? null,
        day: quote.price_time ? indianDay(Date.parse(quote.price_time)) : (quote.session_date ?? null),
        name: quote.instrument?.name ?? key,
      };
    },
    async bars(key, from) {
      const contract = contractOf(key);
      if (contract) return optionBars(nse, contract, from, now());
      const intraday = yahoo.priceHistory?.intraday;
      if (!intraday) return [];
      const interval = now().getTime() - Date.parse(from) > FINE_DAYS * DAY_MS ? "1h" : "15m";
      const found = new Map<string, Bar>();
      let end: string | undefined;
      for (let page = 0; page < PAGES; page++) {
        const read = await intraday(key, { interval, start: from, ...(end ? { end } : {}) });
        for (const bar of read.bars) {
          const { open, high, low, close } = bar;
          if (bar.start < from || bar.revision !== "final") continue;
          // Yahoo adds a bar for the closing price after the session has ended: no one can trade in it.
          if (Date.parse(bar.start) >= closesOn(indianDay(Date.parse(bar.start)))) continue;
          if (open == null || high == null || low == null || close == null) continue;
          found.set(bar.start, { start: bar.start, open, high, low, close });
        }
        if (!read.earlier_end || read.earlier_end < from) break;
        end = read.earlier_end;
      }
      return [...found.values()].sort((a, b) => a.start.localeCompare(b.start));
    },
    async settlement(key) {
      const contract = contractOf(key);
      if (!contract) return null;
      const { expiry } = contract;
      const last = (await contractDays(nse, contract, expiry, expiry)).find((one) => one.date === expiry);
      if (!last?.underlying) return null;
      // The settlement price is an average of the last half hour, never far from the close.
      const settled = last.settle && Math.abs(last.settle / last.underlying - 1) < 0.1;
      return settled ? last.settle : last.underlying;
    },
    async actions(key) {
      if (isOption(key)) return [];
      const read = await exchange.corporateActions?.list?.(key.replace("XBOM:", "XNSE:"));
      return (read?.actions ?? []).flatMap((one) =>
        one.ex_date
          ? [{ ex: one.ex_date, type: one.action_type ?? "unknown", value: one.value ?? null }]
          : [],
      );
    },
    async holidays() {
      const read = await nse.json<{ CM?: { tradingDate?: string }[] }>(
        "holiday-master?type=trading",
        undefined,
        DAY_MS,
      );
      return new Set((read.CM ?? []).flatMap((one) => dayOfNse(one.tradingDate ?? null) ?? []));
    },
    async benchmark() {
      return (await yahoo.quotes?.quote?.(HOME_BENCHMARK).catch(() => undefined))?.price ?? null;
    },
  };
}

async function upstoxPrice(upstox: Upstox, key: string, contract: Contract | undefined): Promise<Price> {
  const quote = await upstox.quote(key);
  if (!contract) {
    const at = quote.at ?? quote.made;
    return {
      price: quote.price,
      at,
      day: at ? indianDay(Date.parse(at)) : null,
      name: (await upstox.nameOf(key)) ?? key.replace(/^XNSE:/, ""),
    };
  }
  const lot = await upstox.lotOf(contract);
  if (!lot) throw new DataError("no_data", `${key} has no lot size`, { source: "Upstox" });
  const price = quote.bid && quote.ask ? (quote.bid + quote.ask) / 2 : quote.price;
  const at = quote.made ?? quote.at;
  return {
    price: Math.round(price * 100) / 100,
    at,
    day: at ? indianDay(Date.parse(at)) : null,
    name: contractKey(contract).slice(4),
    option: { bid: quote.bid, ask: quote.ask, lot },
  };
}

async function optionPrice(nse: NseClient, contract: Contract): Promise<Price> {
  const { underlying, expiry, strike, kind } = contract;
  const chain = await optionChain(nse, underlying, { expiry });
  const row = chain.rows.find((one) => one.strike === strike);
  const side = kind === "CE" ? row?.call : row?.put;
  const price = side?.bid && side.ask ? (side.bid + side.ask) / 2 : (side?.last ?? side?.bid ?? side?.ask);
  if (!side || !price)
    throw new DataError("no_data", `${contractKey(contract).slice(4)} has no price now`, { source: "NSE" });
  return {
    price: Math.round(price * 100) / 100,
    at: chain.at,
    day: indianDay(Date.parse(chain.at)),
    name: contractKey(contract).slice(4),
    option: { bid: side.bid, ask: side.ask, lot: chain.lot },
  };
}

/**
 * A contract's prices since `from`: today's by the minute, and one bar for each day before. Of a day `from` falls
 * in, only the close is known to have come after it.
 */
async function optionBars(nse: NseClient, contract: Contract, from: string, now: Date): Promise<Bar[]> {
  const start = Date.parse(from);
  const today = indianDay(now.getTime());
  const ticks = today <= contract.expiry ? await contractTicks(nse, contract).catch(emptyWhenNone) : [];
  const minutes = new Map<number, Bar>();
  for (const { at, price } of ticks) {
    if (at < start || indianDay(at) !== today || at >= closesOn(today)) continue;
    const minute = Math.floor(at / 60_000) * 60_000;
    const bar = minutes.get(minute);
    if (bar) {
      bar.high = Math.max(bar.high, price);
      bar.low = Math.min(bar.low, price);
      bar.close = price;
    } else
      minutes.set(minute, {
        start: new Date(Math.max(minute, start)).toISOString(),
        open: price,
        high: price,
        low: price,
        close: price,
      });
  }
  const first = indianDay(start);
  const last = [today, contract.expiry].sort()[0] as string;
  const days =
    first < today || !ticks.length ? await contractDays(nse, contract, first, last).catch(emptyWhenNone) : [];
  const earlier = days.flatMap(({ date, open, high, low, close }): Bar[] => {
    if ((date === today && ticks.length) || !open || !high || !low || !close || closesOn(date) <= start)
      return [];
    if (opensOn(date) >= start)
      return [{ start: new Date(opensOn(date)).toISOString(), open, high, low, close }];
    return [
      { start: new Date(closesOn(date) - 60_000).toISOString(), open: close, high: close, low: close, close },
    ];
  });
  return [
    ...earlier.filter((bar) => dayOf(bar) < today || closesOn(today) <= now.getTime()),
    ...minutes.values(),
  ];
}
const dayOf = (bar: Bar) => indianDay(Date.parse(bar.start));
function emptyWhenNone(error: unknown): never[] {
  if (error instanceof DataError && error.kind === "no_data") return [];
  throw error;
}
