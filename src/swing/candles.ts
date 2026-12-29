// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Candlestick patterns read from daily prices, in their textbook definitions, and their use as a filter on a swing
 * rule: a pattern alone is a weak reason to buy, so it only confirms or vetoes what a rule already signals.
 */
import type { Prices, Rule } from "./rules.js";

export type Candles = { bullish: string[]; bearish: string[] };

/** The patterns that session `i` completes; it looks at that session and those before, nothing later. */
export function candlesAt(p: Prices, i: number): Candles {
  const found: Candles = { bullish: [], bearish: [] };
  const at = (k: number) => {
    const [open, high, low, close] = [p.open[k], p.high[k], p.low[k], p.close[k]];
    if (open === undefined || high === undefined || low === undefined || close === undefined) return null;
    const [top, bottom] = [Math.max(open, close), Math.min(open, close)];
    return {
      open,
      high,
      low,
      close,
      top,
      bottom,
      body: top - bottom,
      range: high - low,
      upper: high - top,
      lower: bottom - low,
      green: close > open,
      red: close < open,
      middle: (open + close) / 2,
    };
  };
  const [now, last, before] = [at(i), at(i - 1), at(i - 2)];
  if (!now || !last || now.range <= 0) return found;
  // The usual size of a session, and whether this one ends a fall or a rise of five sessions.
  let usual = 0;
  let counted = 0;
  for (let k = i - 10; k < i; k++) {
    const one = at(k);
    if (one) {
      usual += one.range;
      counted++;
    }
  }
  usual = counted ? usual / counted : now.range;
  const lows = p.low.slice(Math.max(0, i - 4), i + 1);
  const highs = p.high.slice(Math.max(0, i - 4), i + 1);
  const atLow = Math.min(...lows) === Math.min(now.low, last.low);
  const atHigh = Math.max(...highs) === Math.max(now.high, last.high);

  if (
    now.lower >= 2 * now.body &&
    now.upper <= 0.25 * now.range &&
    now.body > 0 &&
    Math.min(...lows) === now.low
  )
    found.bullish.push("hammer");
  if (last.red && now.green && now.open <= last.close && now.close >= last.open && now.body > last.body)
    found.bullish.push("bullish engulfing");
  if (
    last.red &&
    now.green &&
    last.body >= 0.5 * last.range &&
    now.open < last.close &&
    now.close > last.middle &&
    now.close < last.open &&
    atLow
  )
    found.bullish.push("piercing line");
  if (
    before?.red &&
    before.body >= 0.5 * before.range &&
    last.body <= 0.3 * before.body &&
    last.top < before.middle &&
    now.green &&
    now.close > before.middle
  )
    found.bullish.push("morning star");
  if (now.green && now.body >= 0.8 * now.range && now.range >= 1.2 * usual)
    found.bullish.push("strong close");
  if (before && last.high <= before.high && last.low >= before.low && now.close > before.high)
    found.bullish.push("inside-bar breakout");

  if (
    now.upper >= 2 * now.body &&
    now.lower <= 0.25 * now.range &&
    now.body > 0 &&
    Math.max(...highs) === now.high
  )
    found.bearish.push("shooting star");
  if (last.green && now.red && now.open >= last.close && now.close <= last.open && now.body > last.body)
    found.bearish.push("bearish engulfing");
  if (
    last.green &&
    now.red &&
    last.body >= 0.5 * last.range &&
    now.open > last.close &&
    now.close < last.middle &&
    now.close > last.open &&
    atHigh
  )
    found.bearish.push("dark cloud cover");
  if (
    before?.green &&
    before.body >= 0.5 * before.range &&
    last.body <= 0.3 * before.body &&
    last.bottom > before.middle &&
    now.red &&
    now.close < before.middle
  )
    found.bearish.push("evening star");
  if (now.upper >= 0.6 * now.range && now.range >= 1.2 * usual && !found.bearish.includes("shooting star"))
    found.bearish.push("long upper wick");
  return found;
}

/** How a rule is filtered by candles: "candles" needs a bullish one lately and none bearish; "nobear" only none bearish. */
export const FILTERS = ["candles", "nobear"] as const;
export type Filter = (typeof FILTERS)[number];
/** A bullish pattern confirms a signal when it is this recent, in sessions, the signal's own counted. */
const RECENT = 3;

/** Why the candles let a purchase on session `i` through, or null when they do not. */
export function candlesAllow(p: Prices, i: number, filter: Filter): string | null {
  const bearish = candlesAt(p, i).bearish;
  if (bearish.length) return null;
  if (filter === "nobear") return "no bearish candle";
  for (let back = 0; back < RECENT; back++) {
    const [name] = candlesAt(p, i - back).bullish;
    if (name) return back ? `${name} ${back} session${back > 1 ? "s" : ""} before` : name;
  }
  return null;
}

/** `rule`, buying only when the candles allow it; its sales are unchanged. */
export function filtered(rule: Rule, filter: Filter): Rule {
  return {
    ...rule,
    id: `${rule.id}+${filter}`,
    name: `${rule.name}, ${filter === "candles" ? "confirmed by a bullish candle" : "unless the candle is bearish"}`,
    idea:
      `${rule.idea} Filter: ` +
      (filter === "candles"
        ? `bought only when one of the last ${RECENT} sessions made a bullish candlestick pattern and the signal's own session made no bearish one.`
        : "not bought when the signal's session made a bearish candlestick pattern."),
    read(prices) {
      const reading = rule.read(prices);
      return {
        entry(i) {
          const entry = reading.entry(i);
          if (!entry) return null;
          const allowed = candlesAllow(prices, i, filter);
          return allowed ? { stop: entry.stop, why: `${entry.why}; candles: ${allowed}` } : null;
        },
        exit: (i, since) => reading.exit(i, since),
      };
    },
  };
}
