// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * One tactic's intraday account: it is told every completed minute and every price, enters on the price after
 * a signal, leaves at its stop, its target or the day's end, and keeps what each trade made after charges. The
 * same account is driven by past minutes in a test and by live ticks in a session.
 */
import type { Minute } from "../data/india/upstox.js";
import { minuteOf, type Signal, type Tactic } from "./tactics.js";

export const LIMITS = {
  /** The money the account's sizes are reckoned on. */
  capital: 1_000_000,
  /** The most one trade may lose at its stop, of the capital. */
  risk: 0.0025,
  /** The most one position may be worth, of the capital. */
  position: 0.2,
  /** The most positions at once. */
  most: 5,
  /** No entry after this minute of the day (15:00), and everything is closed from this one (15:20). */
  lastEntry: 15 * 60,
  flat: 15 * 60 + 20,
  /** What a market order gives up to the spread when the bid and ask are not known. */
  slip: 0.0003,
} as const;

/**
 * What an intraday round trip in shares costs (Zerodha's list of December 2026): brokerage the lower of ₹20 and
 * 0.03% an order, securities transaction tax on the sale, the exchange's and SEBI's charges, stamp duty on the
 * purchase, and GST on the brokerage and charges.
 */
export function intradayCharges(bought: number, sold: number): number {
  const brokerage = Math.min(20, bought * 0.0003) + Math.min(20, sold * 0.0003);
  const exchange = (bought + sold) * 0.0000297;
  const sebi = (bought + sold) * 0.000001;
  return (
    brokerage + sold * 0.00025 + exchange + sebi + bought * 0.00003 + (brokerage + exchange + sebi) * 0.18
  );
}

export type Trade = {
  tactic: string;
  symbol: string;
  side: "long" | "short";
  quantity: number;
  entered: { t: number; price: number };
  left: { t: number; price: number; why: "stop" | "target" | "time" };
  stop: number;
  target: number;
  why: string;
  /** After charges; and as a multiple of what was risked. */
  net: number;
  charges: number;
  r: number;
};
type Position = Omit<Trade, "left" | "net" | "charges" | "r">;
/** A price as it reaches the account: `traded` when it is one someone dealt at (a tick, a minute's open or close), not a minute's high or low. */
export type Seen = {
  price: number;
  t: number;
  traded: boolean;
  bid?: number | undefined;
  ask?: number | undefined;
};

export class Book {
  readonly trades: Trade[] = [];
  readonly positions = new Map<string, Position>();
  private readonly pending = new Map<string, Signal & { t: number }>();
  private readonly readers = new Map<string, ReturnType<Tactic["start"]>>();
  private readonly bars = new Map<string, Minute[]>();
  private readonly lastSeen = new Map<string, Seen>();

  constructor(
    readonly tactic: Tactic,
    private readonly say: (line: string) => void = () => {},
  ) {}

  /** A new day: what was not closed yesterday is closed at its last price, and every share starts afresh. */
  startDay(before: ReadonlyMap<string, number>) {
    this.endDay();
    this.pending.clear();
    this.readers.clear();
    this.bars.clear();
    for (const [symbol, close] of before) this.readers.set(symbol, this.tactic.start({ close }));
  }
  endDay() {
    for (const [symbol, position] of this.positions) {
      const seen = this.lastSeen.get(symbol);
      this.leave(position, seen?.price ?? position.entered.price, seen?.t ?? position.entered.t, "time");
    }
    this.lastSeen.clear();
  }

  /** A minute of `symbol` is complete. */
  bar(symbol: string, bar: Minute) {
    const bars = this.bars.get(symbol) ?? [];
    if (!bars.length) this.bars.set(symbol, bars);
    bars.push(bar);
    let reader = this.readers.get(symbol);
    if (!reader) {
      reader = this.tactic.start(undefined);
      this.readers.set(symbol, reader);
    }
    const signal = reader(bars);
    if (!signal || this.positions.has(symbol) || minuteOf(bar.t) >= LIMITS.lastEntry) return;
    this.pending.set(symbol, { ...signal, t: bar.t });
  }

  /** A price of `symbol`: a waiting entry is taken at it, and a position is checked against its stop, target and the clock. */
  price(symbol: string, seen: Seen) {
    this.lastSeen.set(symbol, seen);
    const waiting = this.pending.get(symbol);
    if (waiting && seen.traded) {
      this.pending.delete(symbol);
      this.enter(symbol, waiting, seen);
    }
    const position = this.positions.get(symbol);
    if (!position) return;
    const long = position.side === "long";
    const { price, t } = seen;
    if (long ? price <= position.stop : price >= position.stop) {
      // A stop is a market order once touched: at the stop, or worse when the price jumped past it.
      const at = seen.traded
        ? long
          ? Math.min(price, position.stop)
          : Math.max(price, position.stop)
        : position.stop;
      this.leave(position, at * (long ? 1 - LIMITS.slip : 1 + LIMITS.slip), t, "stop");
    } else if (long ? price >= position.target : price <= position.target) {
      // A target is a limit order: at the target, or better when the price jumped past it.
      const at = seen.traded
        ? long
          ? Math.max(price, position.target)
          : Math.min(price, position.target)
        : position.target;
      this.leave(position, at, t, "target");
    } else if (minuteOf(t) >= LIMITS.flat && seen.traded) {
      const at = long ? (seen.bid ?? price * (1 - LIMITS.slip)) : (seen.ask ?? price * (1 + LIMITS.slip));
      this.leave(position, at, t, "time");
    }
  }

  private enter(symbol: string, signal: Signal & { t: number }, seen: Seen) {
    if (this.positions.size >= LIMITS.most || minuteOf(seen.t) > LIMITS.lastEntry) return;
    // The signal is of the minute before: a price that came much later is not its price.
    if (seen.t - signal.t > 3 * 60_000) return;
    const long = signal.side === "long";
    const price = long
      ? (seen.ask ?? seen.price * (1 + LIMITS.slip))
      : (seen.bid ?? seen.price * (1 - LIMITS.slip));
    const risk = long ? price - signal.stop : signal.stop - price;
    const reward = long ? signal.target - price : price - signal.target;
    // Already through its stop or target, or the stop so near that charges decide the trade.
    if (risk <= price * 0.001 || reward <= 0) return;
    const quantity = Math.floor(
      Math.min((LIMITS.capital * LIMITS.risk) / risk, (LIMITS.capital * LIMITS.position) / price),
    );
    if (quantity < 1) return;
    this.positions.set(symbol, {
      tactic: this.tactic.id,
      symbol,
      side: signal.side,
      quantity,
      entered: { t: seen.t, price },
      stop: signal.stop,
      target: signal.target,
      why: signal.why,
    });
    this.say(
      `${this.tactic.id}: ${long ? "BUY" : "SELL SHORT"} ${quantity} ${symbol} at ₹${price.toFixed(2)}, stop ₹${signal.stop.toFixed(2)}, target ₹${signal.target.toFixed(2)} (${signal.why})`,
    );
  }

  private leave(position: Position, price: number, t: number, why: Trade["left"]["why"]) {
    this.positions.delete(position.symbol);
    const long = position.side === "long";
    const [bought, sold] = (long ? [position.entered.price, price] : [price, position.entered.price]).map(
      (one) => one * position.quantity,
    ) as [number, number];
    const charges = intradayCharges(bought, sold);
    const net = sold - bought - charges;
    const risked = Math.abs(position.entered.price - position.stop) * position.quantity;
    this.trades.push({ ...position, left: { t, price, why }, net, charges, r: risked ? net / risked : 0 });
    this.say(
      `${this.tactic.id}: closed ${position.symbol} at ₹${price.toFixed(2)} (${why}): ${net >= 0 ? "+" : "-"}₹${Math.abs(net).toFixed(0)} after charges`,
    );
  }
}

/** A minute of the past as the prices an account would have seen in it: the stop is met before the target. */
export function playMinute(book: Book, symbol: string, bar: Minute) {
  book.price(symbol, { price: bar.open, t: bar.t, traded: true });
  const short = book.positions.get(symbol)?.side === "short";
  const [first, second] = short ? [bar.high, bar.low] : [bar.low, bar.high];
  book.price(symbol, { price: first, t: bar.t + 20_000, traded: false });
  book.price(symbol, { price: second, t: bar.t + 40_000, traded: false });
  book.price(symbol, { price: bar.close, t: bar.t + 59_000, traded: true });
  book.bar(symbol, bar);
}

export type Outcome = {
  tactic: string;
  name: string;
  trades: number;
  won: number;
  net: number;
  charges: number;
  /** The mean of what trades made, as multiples of what they risked. */
  r: number;
  /** Rupees made for each rupee lost; null when nothing was lost. */
  factor: number | null;
  /** The account's value at each day's end, starting at the capital. */
  curve: number[];
  yearly: number;
  deepest: number;
  byWhy: Record<Trade["left"]["why"], number>;
  long: { trades: number; net: number };
  short: { trades: number; net: number };
};
const IST_MS = 5.5 * 3_600_000;
const dayOf = (t: number) => new Date(t + IST_MS).toISOString().slice(0, 10);

/** What `trades` came to over `days`. */
export function outcomeOf(
  tactic: Pick<Tactic, "id" | "name">,
  trades: readonly Trade[],
  days: readonly string[],
): Outcome {
  const byDay = new Map<string, number>();
  for (const trade of trades)
    byDay.set(dayOf(trade.left.t), (byDay.get(dayOf(trade.left.t)) ?? 0) + trade.net);
  const curve = [LIMITS.capital as number];
  let [high, deepest] = [curve[0] as number, 0];
  for (const day of days) {
    const value = (curve.at(-1) as number) + (byDay.get(day) ?? 0);
    curve.push(value);
    high = Math.max(high, value);
    deepest = Math.min(deepest, value / high - 1);
  }
  const sum = (list: readonly Trade[]) => list.reduce((total, one) => total + one.net, 0);
  const [gains, losses] = [trades.filter((one) => one.net > 0), trades.filter((one) => one.net <= 0)];
  const side = (which: Trade["side"]) => {
    const list = trades.filter((one) => one.side === which);
    return { trades: list.length, net: sum(list) };
  };
  const net = sum(trades);
  return {
    tactic: tactic.id,
    name: tactic.name,
    trades: trades.length,
    won: gains.length,
    net,
    charges: trades.reduce((total, one) => total + one.charges, 0),
    r: trades.length ? trades.reduce((total, one) => total + one.r, 0) / trades.length : 0,
    factor: losses.length && sum(losses) < 0 ? sum(gains) / -sum(losses) : null,
    curve,
    yearly: days.length ? (1 + net / LIMITS.capital) ** (252 / days.length) - 1 : 0,
    deepest,
    byWhy: {
      stop: trades.filter((one) => one.left.why === "stop").length,
      target: trades.filter((one) => one.left.why === "target").length,
      time: trades.filter((one) => one.left.why === "time").length,
    },
    long: side("long"),
    short: side("short"),
  };
}

/** Every tactic over the minutes of `shares`, each with an account of its own; and the trades, for looking closer. */
export function testTactics(
  tactics: readonly Tactic[],
  shares: ReadonlyMap<string, readonly Minute[]>,
): { days: string[]; outcomes: Outcome[]; trades: Trade[] } {
  const byDay = new Map<string, { symbol: string; bar: Minute }[]>();
  for (const [symbol, bars] of shares)
    for (const bar of bars) {
      const day = dayOf(bar.t);
      const list = byDay.get(day) ?? [];
      if (!list.length) byDay.set(day, list);
      list.push({ symbol, bar });
    }
  const days = [...byDay.keys()].sort();
  const books = tactics.map((tactic) => new Book(tactic));
  const closes = new Map<string, number>();
  for (const day of days) {
    const list = (byDay.get(day) as { symbol: string; bar: Minute }[]).sort((a, b) => a.bar.t - b.bar.t);
    for (const book of books) book.startDay(closes);
    for (const { symbol, bar } of list) {
      for (const book of books) playMinute(book, symbol, bar);
      closes.set(symbol, bar.close);
    }
  }
  for (const book of books) book.endDay();
  // The first day has no close before it: it only gives the second its closes.
  const counted = days.slice(1);
  return {
    days: counted,
    outcomes: books.map((book) =>
      outcomeOf(
        book.tactic,
        book.trades.filter((one) => dayOf(one.left.t) !== days[0]),
        counted,
      ),
    ),
    trades: books.flatMap((book) => book.trades),
  };
}
