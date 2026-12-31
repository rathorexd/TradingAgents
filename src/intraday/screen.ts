// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The live screen of the intraday session: every share's last price as its ticks come, where it stands against
 * yesterday's close and the day's average price, and what each tactic holds. It keeps no account of its own:
 * it is told the ticks and reads the tactics' accounts.
 */
import type { Book } from "./book.js";

const IST_MS = 5.5 * 3_600_000;
const clockOf = (t: number) => new Date(t + IST_MS).toISOString().slice(11, 19);
const rupees = (value: number) =>
  `${value < 0 ? "-" : "+"}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
const price = (value: number | undefined) => (value === undefined ? "-" : value.toFixed(2));
const percent = (value: number | undefined) =>
  value === undefined ? "-" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;
const short = (value: number) =>
  value >= 1e7
    ? `${(value / 1e7).toFixed(2)}cr`
    : value >= 1e5
      ? `${(value / 1e5).toFixed(2)}L`
      : value.toLocaleString("en-IN");

export type Quote = {
  symbol: string;
  price: number;
  /** +1 or -1: which way the last change of price went, and when the screen saw it. */
  way: number;
  movedAt: number;
  bid: number | undefined;
  ask: number | undefined;
  /** The day's volume as the exchange counts it. */
  volume: number | undefined;
  /** Rupees and shares of the trades seen, for the average price. */
  value: number;
  traded: number;
  ticks: number;
  /** When the last trade was made. */
  at: number;
};

/** The last of every share, built tick by tick. */
export class Tape {
  readonly quotes = new Map<string, Quote>();
  ticks = 0;
  /** When the newest trade seen was made. */
  latest = 0;

  add(
    tick: {
      symbol: string;
      at: number;
      price: number;
      size: number;
      bid: number | undefined;
      ask: number | undefined;
      volume: number | undefined;
    },
    now: number,
  ) {
    this.ticks++;
    this.latest = Math.max(this.latest, tick.at);
    let quote = this.quotes.get(tick.symbol);
    if (!quote) {
      quote = {
        symbol: tick.symbol,
        price: tick.price,
        way: 0,
        movedAt: 0,
        bid: undefined,
        ask: undefined,
        volume: undefined,
        value: 0,
        traded: 0,
        ticks: 0,
        at: tick.at,
      };
      this.quotes.set(tick.symbol, quote);
    }
    if (tick.price !== quote.price) {
      quote.way = tick.price > quote.price ? 1 : -1;
      quote.movedAt = now;
    }
    // What was dealt since the last tick: the rise of the day's volume, or the trade's own size when that is not known.
    const dealt =
      tick.volume !== undefined && quote.volume !== undefined
        ? Math.max(0, tick.volume - quote.volume)
        : tick.size;
    quote.value += tick.price * dealt;
    quote.traded += dealt;
    quote.price = tick.price;
    quote.bid = tick.bid ?? quote.bid;
    quote.ask = tick.ask ?? quote.ask;
    quote.volume = tick.volume ?? quote.volume;
    quote.at = tick.at;
    quote.ticks++;
  }
}

export type Sort = "name" | "move" | "ticks";
export type Cell = [text: string, colour?: string | undefined];
const GREEN = "32";
const RED = "31";
const DIM = "2";
const BOLD = "1";
/** How long a changed price stays lit. */
const LIT_MS = 800;

/** Cells as one row at most ${"`"}columns${"`"} wide, coloured when asked. */
export function rowOf(cells: readonly Cell[], columns: number, colour: boolean): string {
  let left = columns;
  let row = "";
  for (const [text, code] of cells) {
    if (left <= 0) break;
    const part = text.slice(0, left);
    left -= part.length;
    row += colour && code ? `\x1b[${code}m${part}\x1b[0m` : part;
  }
  return row;
}

/**
 * The screen as rows of text. Shares that a tactic holds come first; what does not fit in ${"`"}rows${"`"} is counted
 * in a row of its own.
 */
export function frame(view: {
  day: string;
  now: number;
  tape: Tape;
  books: readonly Book[];
  closes: ReadonlyMap<string, number>;
  events: readonly string[];
  /** Whether ticks are still coming, so that ages are reckoned from the clock. */
  following: boolean;
  rows: number;
  columns: number;
  colour: boolean;
  sort: Sort;
}): string[] {
  const { tape, books, closes, now, colour, columns } = view;
  const row = (cells: readonly Cell[]) => rowOf(cells, columns, colour);
  const held = new Map<string, string[]>();
  let running = 0;
  const tactics = books.map((book) => {
    let open = 0;
    for (const position of book.positions.values()) {
      const last = tape.quotes.get(position.symbol)?.price ?? position.entered.price;
      const gain =
        (position.side === "long" ? last - position.entered.price : position.entered.price - last) *
        position.quantity;
      open += gain;
      const texts = held.get(position.symbol) ?? [];
      if (!texts.length) held.set(position.symbol, texts);
      texts.push(
        `${book.tactic.id} ${position.side === "long" ? "LONG" : "SHORT"} ${position.quantity} at ${position.entered.price.toFixed(2)} stop ${position.stop.toFixed(2)} target ${position.target.toFixed(2)} now ${rupees(gain)}`,
      );
    }
    running += open;
    const closed = book.trades.reduce((sum, trade) => sum + trade.net, 0);
    return { id: book.tactic.id, trades: book.trades.length, closed, held: book.positions.size, open };
  });
  const change = (quote: Quote) => {
    const close = closes.get(quote.symbol);
    return close ? quote.price / close - 1 : undefined;
  };
  const quotes = [...tape.quotes.values()].sort((a, b) => {
    const first = Number(held.has(b.symbol)) - Number(held.has(a.symbol));
    if (first) return first;
    if (view.sort === "move") return Math.abs(change(b) ?? 0) - Math.abs(change(a) ?? 0);
    if (view.sort === "ticks") return b.ticks - a.ticks;
    return a.symbol.localeCompare(b.symbol);
  });
  const closed = tactics.reduce((sum, one) => sum + one.closed, 0);
  const age = view.following ? (now - tape.latest) / 1000 : 0;
  const lines = [
    row([
      [`INTRADAY ${view.day}  ${clockOf(view.following ? now : tape.latest)}`, BOLD],
      [`   ${tape.ticks.toLocaleString("en-IN")} ticks of ${tape.quotes.size} shares   `],
      view.following
        ? [`last tick ${age.toFixed(1)}s ago`, age > 15 ? RED : GREEN]
        : ["not following: the recorded day as it ended", DIM],
      ["   virtual money: nothing here reaches a broker", DIM],
    ]),
    row([
      [
        `${"SHARE".padEnd(12)}${"LAST".padStart(10)}${"DAY".padStart(8)}${"BID".padStart(10)}${"ASK".padStart(10)}${"AVERAGE".padStart(10)}${"FROM IT".padStart(8)}${"VOLUME".padStart(9)}${"TICKS".padStart(7)}${"AGE".padStart(5)}  HELD BY A TACTIC`,
        DIM,
      ],
    ]),
  ];
  // What is left for shares once the heading, the tactics, the latest events and the last row have their rows.
  const events = view.events.slice(-Math.max(0, Math.min(6, view.rows - 14)));
  const room = Math.max(3, view.rows - lines.length - tactics.length - events.length - 5);
  const shown = quotes.length > room ? quotes.slice(0, room - 1) : quotes;
  for (const quote of shown) {
    const moved = change(quote);
    const average = quote.traded ? quote.value / quote.traded : undefined;
    const away = average ? quote.price / average - 1 : undefined;
    const lit = view.following && now - quote.movedAt < LIT_MS;
    const way = quote.way > 0 ? GREEN : quote.way < 0 ? RED : undefined;
    const seconds = view.following ? Math.max(0, (now - quote.at) / 1000) : 0;
    lines.push(
      row([
        [quote.symbol.slice(0, 11).padEnd(12), held.has(quote.symbol) ? BOLD : undefined],
        [price(quote.price).padStart(10), lit && way ? `7;${way}` : way],
        [percent(moved).padStart(8), moved === undefined ? DIM : moved >= 0 ? GREEN : RED],
        [price(quote.bid).padStart(10)],
        [price(quote.ask).padStart(10)],
        [price(average).padStart(10), DIM],
        [percent(away).padStart(8), away === undefined ? DIM : away >= 0 ? GREEN : RED],
        [(quote.volume === undefined ? "-" : short(quote.volume)).padStart(9), DIM],
        [String(quote.ticks).padStart(7), DIM],
        [(seconds >= 100 ? `${Math.floor(seconds / 60)}m` : `${seconds.toFixed(0)}s`).padStart(5), DIM],
        [`  ${(held.get(quote.symbol) ?? []).join("; ")}`, BOLD],
      ]),
    );
  }
  if (shown.length < quotes.length)
    lines.push(
      row([[`... and ${quotes.length - shown.length} more shares: make the window taller to see them`, DIM]]),
    );
  lines.push(
    "",
    row([
      ["TACTICS  ", BOLD],
      [`closed trades ${rupees(closed)} after charges, open positions ${rupees(running)} before charges`],
    ]),
  );
  for (const one of tactics)
    lines.push(
      row([
        [`  ${one.id.padEnd(14)}`],
        [
          `${String(one.trades).padStart(3)} closed ${rupees(one.closed).padStart(10)}`,
          one.closed < 0 ? RED : GREEN,
        ],
        [`   ${one.held} open ${rupees(one.open).padStart(9)}`, one.open < 0 ? RED : GREEN],
      ]),
    );
  if (events.length) lines.push(row([["LATEST", BOLD]]));
  for (const event of events) lines.push(row([[`  ${event}`]]));
  if (view.following) lines.push(row([["Ctrl-C leaves this screen; the session it shows goes on.", DIM]]));
  return lines;
}
