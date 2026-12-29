// SPDX-License-Identifier: Apache-2.0
/**
 * A rule traded over past prices as one account: signals at a close are bought at the next open, sized by their stop,
 * with charges and slippage. Where a day's prices leave the order of events open, the worse one is taken.
 */
import { deliveryCharges } from "../paper/charges.js";
import { type Prices, type Reading, type Rule, SIZING, sharesFor, sma, strengthOf } from "./rules.js";

/** What each trade loses to the spread: more than for a large share, as the lists hold middling ones too. */
const SLIPPAGE = 0.001;

export type Closed = {
  symbol: string;
  bought: string;
  sold: string;
  entry: number;
  exit: number;
  gain: number;
  risked: number;
  days: number;
  why: string;
};
export type Curve = { growth: number; yearly: number; deepest: number };
export type Result = {
  rule: string;
  from: string;
  to: string;
  shares: number;
  start: number;
  end: number;
  own: Curve;
  /** The account's value at each session's close, the start first. */
  daily: number[];
  /** The index, and the same shares bought in equal parts on the first day and held. */
  index: Curve;
  held: Curve;
  trades: Closed[];
  stillOpen: number;
  won: number;
  averageWin: number | null;
  averageLoss: number | null;
  profitFactor: number | null;
  /** The average trade, in units of what its stop put at risk. */
  expectancy: number | null;
  averageDays: number | null;
  invested: number;
  charges: number;
  years: { year: string; own: number; index: number; held: number }[];
};

type Open = {
  symbol: string;
  quantity: number;
  entry: number;
  cost: number;
  stop: number;
  risked: number;
  since: number;
  bought: string;
};

function curveOf(values: readonly number[], days: number): Curve {
  let high = values[0] ?? 0;
  let deepest = 0;
  for (const value of values) {
    high = Math.max(high, value);
    deepest = Math.min(deepest, value / high - 1);
  }
  const growth = (values.at(-1) ?? 0) / (values[0] ?? 1);
  return { growth: growth - 1, yearly: growth ** (365.25 / Math.max(1, days)) - 1, deepest };
}

/** Whether `symbol` belongs to the list being traded on `date`, by what was known before it. */
export type Member = (symbol: string, date: string) => boolean;

export function backtest(
  rule: Rule,
  shares: readonly Prices[],
  index: Prices,
  from: string,
  start = 1_000_000,
  /** The last day to trade (the end of the prices unless given), and the list's members when they change. */
  { to, member }: { to?: string; member?: Member } = {},
): Result {
  const calendar = index.dates.filter((date) => date >= from && (!to || date <= to));
  if (calendar.length < 60) throw new Error("There are too few sessions to test on.");
  const market = sma(index.close, 200);
  const desk = shares.map((prices) => ({
    prices,
    reading: rule.read(prices) as Reading,
    at: new Map(prices.dates.map((date, i) => [date, i])),
  }));
  const of = new Map(desk.map((one) => [one.prices.symbol, one]));

  let cash = start;
  let charges = 0;
  let invested = 0;
  const open = new Map<string, Open>();
  const trades: Closed[] = [];
  const equity: number[] = [];
  let toSell = new Map<string, string>();
  let toBuy: { symbol: string; stop: number }[] = [];
  let worth = start;
  const last = new Map<string, number>();

  const sell = (one: Open, price: number, date: string, i: number, why: string) => {
    const got = price * (1 - SLIPPAGE) * one.quantity;
    const fee = deliveryCharges("SELL", got, "XNSE", true).total;
    charges += fee;
    cash += got - fee;
    open.delete(one.symbol);
    trades.push({
      symbol: one.symbol,
      bought: one.bought,
      sold: date,
      entry: one.entry,
      exit: price * (1 - SLIPPAGE),
      gain: got - fee - one.cost,
      risked: one.risked,
      days: i - one.since + 1,
      why,
    });
  };

  for (const date of calendar) {
    // The open: what yesterday's close decided. A share that did not trade today waits.
    const waiting = new Map<string, string>();
    for (const [symbol, why] of toSell) {
      const [one, share] = [open.get(symbol), of.get(symbol)];
      const i = share?.at.get(date);
      if (!one || !share) continue;
      if (i === undefined) waiting.set(symbol, why);
      else sell(one, share.prices.open[i] as number, date, i, why);
    }
    for (const { symbol, stop } of toBuy) {
      const share = of.get(symbol);
      const i = share?.at.get(date);
      if (!share || i === undefined || open.size >= SIZING.most) continue;
      const price = (share.prices.open[i] as number) * (1 + SLIPPAGE);
      const affordable = Math.floor((cash * 0.997) / price);
      const quantity = Math.min(sharesFor(worth, price, stop), affordable);
      if (quantity < 1) continue;
      const value = price * quantity;
      const fee = deliveryCharges("BUY", value, "XNSE", false).total;
      charges += fee;
      cash -= value + fee;
      open.set(symbol, {
        symbol,
        quantity,
        entry: price,
        cost: value + fee,
        stop,
        risked: (price - stop) * quantity,
        since: i,
        bought: date,
      });
    }
    // The day: stops, on the first day too.
    for (const one of [...open.values()]) {
      const share = of.get(one.symbol);
      const i = share?.at.get(date);
      if (!share || i === undefined) continue;
      if ((share.prices.low[i] as number) <= one.stop)
        sell(one, Math.min(share.prices.open[i] as number, one.stop), date, i, "stop");
    }
    // The close: the account's worth, and tomorrow's orders.
    let inShares = 0;
    toSell = waiting;
    const found: { symbol: string; stop: number; strength: number }[] = [];
    const m = index.dates.indexOf(date);
    const up = market[m] !== null && (index.close[m] as number) > (market[m] as number);
    for (const { prices, reading, at } of desk) {
      const i = at.get(date);
      if (i !== undefined) last.set(prices.symbol, prices.close[i] as number);
      const one = open.get(prices.symbol);
      if (one) {
        inShares += one.quantity * (last.get(prices.symbol) ?? one.entry);
        const why = i === undefined ? null : reading.exit(i, one.since);
        if (why) toSell.set(prices.symbol, why);
      } else if (up && i !== undefined && (!member || member(prices.symbol, date))) {
        const signal = reading.entry(i);
        if (signal) found.push({ symbol: prices.symbol, stop: signal.stop, strength: strengthOf(prices, i) });
      }
    }
    toBuy = found.sort((a, b) => b.strength - a.strength);
    worth = cash + inShares;
    invested += inShares / worth;
    equity.push(worth);
  }

  const lookup = new Map(index.dates.map((date, i) => [date, index.close[i] as number]));
  const indexed = calendar.map((date) => lookup.get(date) as number);
  const first = calendar[0] as string;
  const held = member
    ? membersCurve(desk, calendar, member)
    : heldCurve(
        desk.filter((one) => one.at.has(first)),
        calendar,
      );
  const days = (Date.parse(calendar.at(-1) as string) - Date.parse(first)) / 86_400_000;
  const wins = trades.filter((one) => one.gain > 0);
  const losses = trades.filter((one) => one.gain <= 0);
  const total = (of: readonly Closed[]) => of.reduce((sum, one) => sum + one.gain, 0);
  const mean = (values: readonly number[]) =>
    values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  const years = [...new Set(calendar.map((date) => date.slice(0, 4)))].map((year) => {
    const from = calendar.findIndex((date) => date.startsWith(year));
    const to = calendar.findLastIndex((date) => date.startsWith(year));
    const change = (values: readonly number[]) =>
      (values[to] as number) / (values[Math.max(0, from - 1)] as number) - 1;
    return { year, own: change(equity), index: change(indexed), held: change(held) };
  });
  return {
    rule: rule.id,
    from: first,
    to: calendar.at(-1) as string,
    shares: shares.length,
    start,
    end: equity.at(-1) as number,
    own: curveOf([start, ...equity], days),
    daily: [start, ...equity],
    index: curveOf(indexed, days),
    held: curveOf(held, days),
    trades,
    stillOpen: open.size,
    won: wins.length,
    averageWin: mean(wins.map((one) => one.gain)),
    averageLoss: mean(losses.map((one) => one.gain)),
    profitFactor: losses.length && total(losses) ? total(wins) / -total(losses) : null,
    expectancy: mean(trades.map((one) => one.gain / one.risked)),
    averageDays: mean(trades.map((one) => one.days)),
    invested: invested / calendar.length,
    charges,
    years,
  };
}

/** Equal parts of `desk`'s shares bought at the first close and left alone. */
function heldCurve(
  desk: readonly { prices: Prices; at: Map<string, number> }[],
  calendar: readonly string[],
): number[] {
  const ratio = desk.map(() => 1);
  return calendar.map((date) => {
    desk.forEach(({ prices, at }, k) => {
      const [i, base] = [at.get(date), at.get(calendar[0] as string)];
      if (i !== undefined && base !== undefined)
        ratio[k] = (prices.close[i] as number) / (prices.close[base] as number);
    });
    return ratio.reduce((sum, one) => sum + one, 0) / Math.max(1, ratio.length);
  });
}

/** Equal parts of whichever shares are members each day: the list itself, as it changed. */
function membersCurve(
  desk: readonly { prices: Prices; at: Map<string, number> }[],
  calendar: readonly string[],
  member: Member,
): number[] {
  let level = 1;
  return calendar.map((date, day) => {
    if (!day) return level;
    let [sum, count] = [0, 0];
    for (const { prices, at } of desk) {
      const i = at.get(date);
      // Yesterday's member, so that today's change is earned by a share chosen before it.
      if (i === undefined || i < 1 || !member(prices.symbol, calendar[day - 1] as string)) continue;
      sum += (prices.close[i] as number) / (prices.close[i - 1] as number) - 1;
      count++;
    }
    level *= 1 + (count ? sum / count : 0);
    return level;
  });
}
