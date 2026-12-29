// SPDX-License-Identifier: Apache-2.0
/**
 * Kite, through Zerodha's own command line (`kite --json`): live quotes and candles for a signed-in user.
 * It shares the session `kite auth login` made, so no key or token passes through here. This file only
 * ever runs the three read commands below; nothing in it can place, change or cancel an order.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { addDays } from "../../contracts/index.js";
import type { Call, DailyBars, DataProvider, Quote } from "../capabilities.js";
import { DataError } from "../errors.js";
import { Kept } from "./http.js";
import { listingOf, referenceFor } from "./listings.js";
import { instantInIndia, numberOf } from "./parse.js";

const NAME = "Kite";
const TIMEOUT_MS = 20_000;
const SIGNED_OUT = "Kite is not signed in (run `kite auth login` in your own terminal, once a day)";

type ReadCommand =
  | ["market", "quote", ...string[]]
  | ["market", "resolve", string]
  | ["historical", "candles", ...string[]];
/** Runs one read command and gives its JSON; the tests pass their own. */
export type KiteRunner = (command: ReadCommand, signal?: AbortSignal) => Promise<unknown>;

function binary(): string {
  const given = process.env.KITE_BIN;
  if (given) return given;
  const local = process.env.LOCALAPPDATA;
  const installed = local ? join(local, "Programs", "kite", "kite.exe") : "";
  return installed && existsSync(installed) ? installed : "kite";
}

function failure(message: string, type: string | undefined): DataError {
  if (type === "MissingSession" || /not logged in/i.test(message))
    return new DataError("not_configured", SIGNED_OUT, { source: NAME });
  if (type === "TokenException" || /session expired/i.test(message))
    return new DataError("rejected", "Kite's session has ended: sign in again with `kite auth login`", {
      source: NAME,
    });
  if (/too many requests|rate limit/i.test(message))
    return new DataError("rate_limited", "Kite is limiting requests", { source: NAME });
  return new DataError("unavailable", `Kite: ${message}`, { source: NAME });
}

export const runKite: KiteRunner = (command, signal) =>
  new Promise((resolve, reject) => {
    execFile(
      binary(),
      ["--json", ...command],
      { timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...(signal ? { signal } : {}) },
      (error, stdout) => {
        let answer: { ok?: boolean; error?: { message?: string; type?: string } } | undefined;
        try {
          answer = JSON.parse(stdout);
        } catch {}
        if (answer?.error) return reject(failure(answer.error.message ?? "failed", answer.error.type));
        if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT")
          return reject(
            new DataError("not_configured", "the Kite command line is not installed", { source: NAME }),
          );
        if (error || answer === undefined)
          return reject(new DataError("unavailable", "Kite gave no readable answer", { source: NAME }));
        resolve(answer);
      },
    );
  });

type KiteQuote = {
  timestamp?: string;
  last_price?: number;
  volume?: number;
  net_change?: number;
  average_price?: number;
  ohlc?: { open?: number; high?: number; low?: number; close?: number };
};
type Candle = [string, number, number, number, number, number, ...number[]];

/** How Kite spells what a key names. */
function spelled(key: string): string {
  const reference = referenceFor(key);
  if (reference?.kite) return reference.kite;
  const { venue, symbol } = listingOf(key, NAME, ["XNSE", "XBOM"]);
  return `${venue === "XNSE" ? "NSE" : "BSE"}:${symbol}`;
}

function quoteOf(key: string, raw: KiteQuote): Quote {
  const [date, time] = (raw.timestamp ?? "").split(/[ T]/);
  const close = numberOf(raw.ohlc?.close);
  const price = numberOf(raw.last_price);
  const change = close && price !== null ? price - close : null;
  return {
    instrument: { key, name: key, currency: "INR" },
    quote_kind: "last",
    price,
    price_basis: "as traded",
    price_time: date && time ? instantInIndia(`${date}T${time.slice(0, 8)}`) : null,
    session_date: date || null,
    previous_close: close,
    change: change === null ? null : Number(change.toFixed(4)),
    change_percent: change === null || !close ? null : Number(((change / close) * 100).toFixed(2)),
    day: {
      open: numberOf(raw.ohlc?.open),
      high: numberOf(raw.ohlc?.high),
      low: numberOf(raw.ohlc?.low),
      volume: numberOf(raw.volume),
    },
  };
}

export function kiteProvider(options: { run?: KiteRunner; now?: () => Date } = {}): DataProvider {
  const run = options.run ?? runKite;
  const now = options.now ?? (() => new Date());
  const kept = new Kept();
  /** While signed out, calls are answered at once rather than starting the program each time. */
  let signedOut: { until: number; error: DataError } | undefined;

  const read = async (command: ReadCommand, call?: Call): Promise<unknown> => {
    if (signedOut && signedOut.until > Date.now()) throw signedOut.error;
    try {
      return await run(command, call?.signal);
    } catch (error) {
      if (error instanceof DataError && (error.kind === "not_configured" || error.kind === "rejected"))
        signedOut = { until: Date.now() + 30_000, error };
      throw error;
    }
  };

  const quotes = async (keys: readonly string[], call?: Call) => {
    const names = keys.map((key) => {
      try {
        return spelled(key);
      } catch (error) {
        if (error instanceof DataError) return error;
        throw error;
      }
    });
    const asked = names.filter((name): name is string => typeof name === "string");
    const answer = asked.length
      ? ((await read(["market", "quote", ...new Set(asked)], call)) as Record<string, KiteQuote | undefined>)
      : {};
    return keys.map((key, i) => {
      const name = names[i] as string | DataError;
      if (name instanceof DataError) return { key, error: name };
      const found = answer[name];
      return found?.last_price
        ? { key, quote: quoteOf(key, found) }
        : { key, error: new DataError("unsupported", `Kite has no quote for ${key}`, { source: NAME }) };
    });
  };

  const tokenOf = (key: string, call?: Call): Promise<number> => {
    const name = spelled(key);
    return kept.get(name, 6 * 3_600_000, async () => {
      const [exchange, ...rest] = name.split(":");
      const symbol = rest.join(":");
      const answer = (await run(["market", "resolve", name], call?.signal)) as {
        matches?: { exchange: string; tradingsymbol: string; instrument_token: number }[];
      };
      // It also lists near matches (M&M gives M&MFIN too): only the exact symbol will do.
      const exact = answer.matches?.find((one) => one.exchange === exchange && one.tradingsymbol === symbol);
      if (!exact) throw new DataError("unsupported", `Kite does not list ${key}`, { source: NAME });
      return exact.instrument_token;
    });
  };

  const candles = async (
    key: string,
    interval: "day" | "60minute" | "15minute",
    from: string,
    to: string,
    call?: Call,
  ) => {
    if (signedOut && signedOut.until > Date.now()) throw signedOut.error;
    const token = await tokenOf(key, call);
    const answer = (await read(
      [
        "historical",
        "candles",
        "--instrument-token",
        String(token),
        "--interval",
        interval,
        "--from",
        from,
        "--to",
        to,
      ],
      call,
    )) as { candles?: unknown[] } | unknown[];
    const rows = Array.isArray(answer) ? answer : answer.candles;
    if (!Array.isArray(rows) || rows.some((row) => !Array.isArray(row) || typeof row[0] !== "string"))
      throw new DataError("unavailable", "Kite's candles came in a form that could not be read", {
        source: NAME,
      });
    // Kite writes the offset as +0530, which not every date parser takes.
    return (rows as Candle[]).map(
      ([at, ...rest]) => [at.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"), ...rest] as Candle,
    );
  };

  const BASIS = "as Kite serves it; which corporate actions it adjusts for is not stated in the answer";
  const daily = async (
    key: string,
    window: { from: string; to: string },
    call?: Call,
  ): Promise<DailyBars> => {
    const rows = await candles(key, "day", `${window.from} 00:00:00`, `${window.to} 23:59:59`, call);
    const india = new Date(now().getTime() + 5.5 * 3_600_000).toISOString();
    // The session under way is not a daily bar yet.
    const done = rows.filter(
      (row) => row[0].slice(0, 10) < india.slice(0, 10) || india.slice(11, 16) >= "16:00",
    );
    const bars = done.map(([at, open, high, low, close, volume], i) => ({
      date: at.slice(0, 10),
      open,
      high,
      low,
      close,
      volume,
      revision: i < done.length - 1 ? ("final" as const) : ("provisional" as const),
    }));
    return {
      instrument: { key, name: key, currency: "INR" },
      price_basis: BASIS,
      bars,
      coverage: {
        from: bars[0]?.date ?? null,
        through: bars.at(-1)?.date ?? null,
        complete: null,
        missing_sessions: 0,
      },
      earlier_end: bars.length ? addDays(window.from, -1) : null,
    };
  };

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: async (key, call) => {
          const [one] = await quotes([key], call);
          if (!one?.quote)
            throw one?.error ?? new DataError("unavailable", "Kite gave no answer", { source: NAME });
          return one.quote;
        },
        many: async (keys, call) => {
          const all = await quotes(keys, call);
          return {
            quotes: all.flatMap((one) => (one.quote ? [{ instrument: one.key, quote: one.quote }] : [])),
            errors: all.flatMap((one) =>
              one.error ? [{ instrument: one.key, message: one.error.message, kind: one.error.kind }] : [],
            ),
          };
        },
      },
      priceHistory: {
        daily,
        dailyPair: async ([first, second], window, call) => [
          await daily(first, window, call),
          await daily(second, window, call),
        ],
        intraday: async (key, { interval, start, end }, call) => {
          const local = (instant: number) =>
            new Date(instant + 5.5 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
          const until = end ? Date.parse(end.length === 10 ? `${end}T23:59:59Z` : end) : now().getTime();
          // One request covers at most 200 days of 15-minute candles.
          const from = Math.max(Date.parse(start), until - 200 * 86_400_000);
          const rows = await candles(
            key,
            interval === "1h" ? "60minute" : "15minute",
            local(from),
            local(until),
            call,
          );
          const page = rows.slice(-400);
          const length = interval === "1h" ? 3_600_000 : 900_000;
          return {
            instrument: { key, name: key, currency: "INR" },
            price_basis: BASIS,
            bars: page.map(([at, open, high, low, close, volume]) => ({
              start: new Date(at).toISOString(),
              date: at.slice(0, 10),
              open,
              high,
              low,
              close,
              volume,
              revision:
                Date.parse(at) + length <= now().getTime() ? ("final" as const) : ("provisional" as const),
            })),
            missing_sessions: 0,
            incomplete_because: null,
            history_from: null,
            earlier_end:
              page.length < rows.length
                ? new Date(Date.parse((page[0] as Candle)[0]) - 1000).toISOString()
                : null,
          };
        },
      },
    },
  };
}
