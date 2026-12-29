// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Upstox as a source of market data: prices of the moment, option contracts, minute candles and the address of
 * the tick feed. It reads only; no order is ever sent from here. The access token is the user's own, kept in
 * `<home>/upstox.token`; Upstox's usage policy allows its data for one's own paper trading, not for showing to others.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { type Contract, contractOf } from "../../contracts/option.js";
import { DataError } from "../errors.js";

const API = "https://api.upstox.com";
const INSTRUMENTS = "https://assets.upstox.com/market-quote/instruments/exchange/NSE.json.gz";
const SOURCE = "Upstox";
export const TOKEN_FILE = "upstox.token";
/** The indices NSE lists options on, by the name their contracts carry. */
const INDICES: Record<string, string> = {
  NIFTY: "NSE_INDEX|Nifty 50",
  BANKNIFTY: "NSE_INDEX|Nifty Bank",
  FINNIFTY: "NSE_INDEX|Nifty Fin Service",
  MIDCPNIFTY: "NSE_INDEX|NIFTY MID SELECT",
  INDIAVIX: "NSE_INDEX|India VIX",
};
/** A price is asked for again only after this long: every holding of a look then comes in one request. */
const QUOTE_MS = 2000;
/** Upstox allows 50 requests a second and 500 a minute; candles are asked for one at a time, this far apart. */
const GAP_MS = 140;
const DAY_MS = 86_400_000;
const IST_MS = 5.5 * 3_600_000;

export type UpstoxQuote = {
  key: string;
  price: number;
  /** When it last traded, and when the quote was made. */
  at: string | null;
  made: string | null;
  close: number | null;
  bid: number | null;
  ask: number | null;
  volume: number | null;
  oi: number | null;
};
export type Minute = { t: number; open: number; high: number; low: number; close: number; volume: number };
type Listed = {
  /** Shares in NSE's main series, by symbol. */
  shares: Record<string, { key: string; name: string }>;
  /** Option contracts by "NIFTY 2027-01-05 24600 CE". */
  options: Record<string, { key: string; lot: number }>;
  /** What each underlying with options is: its own key, and whether a share. */
  underlyings: Record<string, { key: string; share: boolean; lot: number }>;
};
const optionId = ({ underlying, expiry, strike, kind }: Contract) =>
  `${underlying} ${expiry} ${strike} ${kind}`;
const indianDay = (instant: number) => new Date(instant + IST_MS).toISOString().slice(0, 10);

export class Upstox {
  private readonly home: string;
  private readonly fetch: typeof globalThis.fetch;
  private held: { token: string; read: number } | undefined;
  private listed: Promise<Listed> | undefined;
  private readonly quotes = new Map<string, { quote: UpstoxQuote; read: number }>();
  private readonly wanted = new Set<string>();
  private reading: Promise<void> | undefined;
  private last = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: { home: string; fetch?: typeof globalThis.fetch }) {
    this.home = options.home;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** The access token, or undefined when there is none or it has run out. Read again from its file every half minute. */
  async token(): Promise<string | undefined> {
    if (this.held && Date.now() - this.held.read < 30_000) return this.held.token || undefined;
    const text = (await fs.readFile(join(this.home, TOKEN_FILE), "utf8").catch(() => "")).trim();
    let token = /^[\w-]+\.[\w-]+\.[\w-]+$/.test(text) ? text : "";
    if (token && (tokenEnds(token) ?? Number.POSITIVE_INFINITY) < Date.now()) token = "";
    this.held = { token, read: Date.now() };
    return token || undefined;
  }
  async available(): Promise<boolean> {
    return process.env.TRADINGAGENTS_UPSTOX !== "off" && Boolean(await this.token());
  }

  async get<T>(path: string): Promise<T> {
    const token = await this.token();
    if (!token)
      throw new DataError("not_configured", "there is no valid Upstox access token", { source: SOURCE });
    let answer: Response;
    try {
      answer = await this.fetch(`${API}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new DataError(
        "unavailable",
        `Upstox could not be reached (${error instanceof Error ? error.message : error})`,
        { source: SOURCE },
      );
    }
    const text = await answer.text();
    let body: { status?: string; data?: T; errors?: { errorCode?: string; message?: string }[] } = {};
    try {
      body = JSON.parse(text);
    } catch {}
    if (answer.ok && body.status === "success" && body.data !== undefined) return body.data;
    const why =
      body.errors?.map((one) => `${one.errorCode}: ${one.message}`).join("; ") || `HTTP ${answer.status}`;
    const kind =
      answer.status === 429
        ? "rate_limited"
        : answer.status === 401 || answer.status === 403
          ? "rejected"
          : "unavailable";
    throw new DataError(kind, `Upstox: ${why}`, { source: SOURCE, status: answer.status });
  }
  /** One request at a time, a little apart: for the many requests of a history. */
  private slowly<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(async () => {
      const wait = this.last + GAP_MS - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      try {
        return await work();
      } finally {
        this.last = Date.now();
      }
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** What Upstox lists on NSE, read once a day and kept on disk. */
  instruments(): Promise<Listed> {
    this.listed ??= this.readListed().catch((error) => {
      this.listed = undefined;
      throw error;
    });
    return this.listed;
  }
  private async readListed(): Promise<Listed> {
    const file = join(this.home, "cache", "upstox", "instruments.json");
    const today = indianDay(Date.now());
    const kept = await fs.readFile(file, "utf8").then(
      (text) => JSON.parse(text) as { day: string; listed: Listed },
      () => undefined,
    );
    if (kept?.day === today) return kept.listed;
    try {
      const answer = await this.fetch(INSTRUMENTS, { signal: AbortSignal.timeout(60_000) });
      if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
      const rows = JSON.parse(gunzipSync(Buffer.from(await answer.arrayBuffer())).toString()) as {
        segment?: string;
        instrument_type?: string;
        instrument_key?: string;
        trading_symbol?: string;
        name?: string;
        underlying_symbol?: string;
        underlying_key?: string;
        underlying_type?: string;
        expiry?: number;
        strike_price?: number;
        lot_size?: number;
      }[];
      const listed: Listed = { shares: {}, options: {}, underlyings: {} };
      for (const row of rows) {
        const key = row.instrument_key;
        if (!key) continue;
        if (row.segment === "NSE_EQ" && row.instrument_type === "EQ" && row.trading_symbol)
          listed.shares[row.trading_symbol] = { key, name: row.name ?? row.trading_symbol };
        else if (row.segment === "NSE_FO" && (row.instrument_type === "CE" || row.instrument_type === "PE")) {
          const { underlying_symbol: underlying, expiry, strike_price: strike } = row;
          if (!underlying || !expiry || strike === undefined) continue;
          listed.options[
            optionId({ underlying, expiry: indianDay(expiry), strike, kind: row.instrument_type })
          ] = { key, lot: row.lot_size ?? 1 };
          if (row.underlying_key)
            listed.underlyings[underlying] = {
              key: row.underlying_key,
              share: row.underlying_type === "EQUITY",
              lot: row.lot_size ?? 1,
            };
        }
      }
      if (Object.keys(listed.shares).length < 500) throw new Error("the list came short");
      await fs.mkdir(join(this.home, "cache", "upstox"), { recursive: true });
      await fs.writeFile(file, JSON.stringify({ day: today, listed }));
      return listed;
    } catch (error) {
      // Yesterday's list serves but for contracts listed today.
      if (kept) return kept.listed;
      throw new DataError(
        "unavailable",
        `Upstox's list of instruments could not be read (${error instanceof Error ? error.message : error})`,
        { source: SOURCE },
      );
    }
  }

  /** Upstox's key for one of ours: XNSE:RELIANCE, NFO:NIFTY-05JAN27-24600-CE, NIFTY (an index); undefined when it lists none. */
  async keyOf(ours: string): Promise<string | undefined> {
    const listed = await this.instruments();
    const contract = contractOf(ours);
    if (contract) return listed.options[optionId(contract)]?.key;
    const name = ours.replace(/^XNSE:/, "").toUpperCase();
    if (/nifty_50$/i.test(ours)) return INDICES.NIFTY;
    return INDICES[name] ?? listed.shares[name]?.key ?? listed.underlyings[name]?.key;
  }
  /** The company's name of a share's key, when listed. */
  async nameOf(ours: string): Promise<string | undefined> {
    return (await this.instruments()).shares[ours.replace(/^XNSE:/, "").toUpperCase()]?.name;
  }
  /** The units in one lot of `contract`. */
  async lotOf(contract: Contract): Promise<number | undefined> {
    return (await this.instruments()).options[optionId(contract)]?.lot;
  }

  /**
   * The price of the moment of one of our keys. Every key asked for lately is read with it in one request, so a
   * look at an account of forty holdings is one request, not forty.
   */
  async quote(ours: string): Promise<UpstoxQuote> {
    const key = await this.keyOf(ours);
    if (!key) throw new DataError("unsupported", `Upstox lists no ${ours}`, { source: SOURCE });
    this.wanted.add(key);
    const fresh = () => {
      const found = this.quotes.get(key);
      return found && Date.now() - found.read < QUOTE_MS ? found.quote : undefined;
    };
    if (!fresh()) {
      this.reading ??= this.readQuotes().finally(() => {
        this.reading = undefined;
      });
      await this.reading;
      // Asked for while a request was already on its way without it: one more.
      if (!fresh()) await this.readQuotes();
    }
    const found = fresh();
    if (!found?.price) throw new DataError("no_data", `Upstox has no price for ${ours}`, { source: SOURCE });
    return found;
  }
  private async readQuotes(): Promise<void> {
    const keys = [...this.wanted];
    for (let i = 0; i < keys.length; i += 400) {
      const part = keys.slice(i, i + 400);
      const data = await this.get<Record<string, RawQuote>>(
        `/v2/market-quote/quotes?instrument_key=${encodeURIComponent(part.join(","))}`,
      );
      const read = Date.now();
      for (const raw of Object.values(data)) {
        const key = raw.instrument_token;
        if (!key || !raw.last_price) continue;
        const traded = Number(raw.last_trade_time);
        this.quotes.set(key, {
          read,
          quote: {
            key,
            price: raw.last_price,
            at:
              traded > 0
                ? new Date(traded).toISOString()
                : raw.timestamp
                  ? new Date(raw.timestamp).toISOString()
                  : null,
            made: raw.timestamp ? new Date(raw.timestamp).toISOString() : null,
            close: raw.last_price - (raw.net_change ?? 0) || null,
            bid: raw.depth?.buy?.[0]?.price || null,
            ask: raw.depth?.sell?.[0]?.price || null,
            volume: raw.volume ?? null,
            oi: raw.oi ?? null,
          },
        });
      }
    }
    // What is no longer asked for is dropped at the next start, not here: an account's holdings change slowly.
  }

  /**
   * One-minute candles of `ours` from `from` through `to` (days), oldest first. Months that are over are kept on
   * disk; candles go back to January 2022.
   */
  async minutes(ours: string, from: string, to: string): Promise<Minute[]> {
    const key = await this.keyOf(ours);
    if (!key) throw new DataError("unsupported", `Upstox lists no ${ours}`, { source: SOURCE });
    const today = indianDay(Date.now());
    const found: Minute[] = [];
    for (let month = from.slice(0, 7); month <= to.slice(0, 7); month = nextMonth(month)) {
      const [first, last] = [`${month}-01`, lastDay(month)];
      const over = last < today;
      const file = join(
        this.home,
        "cache",
        "upstox",
        "minutes",
        `${key.replace(/[^\w]/g, "_")}-${month}.json`,
      );
      let rows = over
        ? await fs.readFile(file, "utf8").then(
            (text) => JSON.parse(text) as Minute[],
            () => undefined,
          )
        : undefined;
      if (!rows) {
        const until = over ? last : today;
        const data = await this.slowly(() =>
          this.get<{ candles?: [string, number, number, number, number, number][] }>(
            `/v3/historical-candle/${encodeURIComponent(key)}/minutes/1/${until}/${first}`,
          ),
        );
        rows = (data.candles ?? [])
          .map(([at, open, high, low, close, volume]) => ({
            t: Date.parse(at),
            open,
            high,
            low,
            close,
            volume,
          }))
          .sort((a, b) => a.t - b.t);
        if (over) {
          await fs.mkdir(join(this.home, "cache", "upstox", "minutes"), { recursive: true });
          await fs.writeFile(file, JSON.stringify(rows));
        }
      }
      for (const row of rows) if (indianDay(row.t) >= from && indianDay(row.t) <= to) found.push(row);
    }
    // History ends with yesterday: today's minutes come from their own address.
    if (to >= today && !found.some((row) => indianDay(row.t) === today))
      found.push(...(await this.today(ours)));
    return found;
  }
  /** Today's one-minute candles so far, oldest first. */
  async today(ours: string): Promise<Minute[]> {
    const key = await this.keyOf(ours);
    if (!key) throw new DataError("unsupported", `Upstox lists no ${ours}`, { source: SOURCE });
    const data = await this.slowly(() =>
      this.get<{ candles?: [string, number, number, number, number, number][] }>(
        `/v3/historical-candle/intraday/${encodeURIComponent(key)}/minutes/1`,
      ),
    );
    return (data.candles ?? [])
      .map(([at, open, high, low, close, volume]) => ({ t: Date.parse(at), open, high, low, close, volume }))
      .sort((a, b) => a.t - b.t);
  }
  /** Daily candles, oldest first: [day, open, high, low, close, volume]. */
  async days(
    ours: string,
    from: string,
    to: string,
  ): Promise<{ day: string; open: number; high: number; low: number; close: number; volume: number }[]> {
    const key = await this.keyOf(ours);
    if (!key) throw new DataError("unsupported", `Upstox lists no ${ours}`, { source: SOURCE });
    const data = await this.slowly(() =>
      this.get<{ candles?: [string, number, number, number, number, number][] }>(
        `/v3/historical-candle/${encodeURIComponent(key)}/days/1/${to}/${from}`,
      ),
    );
    return (data.candles ?? [])
      .map(([at, open, high, low, close, volume]) => ({
        day: at.slice(0, 10),
        open,
        high,
        low,
        close,
        volume,
      }))
      .sort((a, b) => a.day.localeCompare(b.day));
  }
  /** The shares NSE lists options on: the liquid ones, some two hundred. */
  async optionable(): Promise<string[]> {
    const { underlyings } = await this.instruments();
    return Object.entries(underlyings)
      .flatMap(([symbol, one]) => (one.share ? [symbol] : []))
      .sort();
  }
  /** The address the tick feed is read from: good for one connection, made at once. */
  async feedAddress(): Promise<string> {
    const data = await this.get<{ authorized_redirect_uri?: string }>("/v3/feed/market-data-feed/authorize");
    if (!data.authorized_redirect_uri)
      throw new DataError("unavailable", "Upstox gave no address for its feed", { source: SOURCE });
    return data.authorized_redirect_uri;
  }
}

type RawQuote = {
  instrument_token?: string;
  last_price?: number;
  net_change?: number;
  volume?: number | null;
  oi?: number | null;
  timestamp?: string;
  last_trade_time?: string;
  depth?: { buy?: { price: number }[]; sell?: { price: number }[] };
};
/** When a token runs out, by what is written in it; undefined when it does not say. */
export function tokenEnds(token: string): number | undefined {
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
      exp?: number;
    };
    return exp ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}
const nextMonth = (month: string) => {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, "0")}`;
};
const lastDay = (month: string) =>
  new Date(Date.parse(`${nextMonth(month)}-01T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
