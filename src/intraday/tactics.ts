// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Intraday tactics: each reads a share's minutes of today as they complete and says when to enter, with a stop
 * and a target. Positions are closed the same day. Their figures are set here once, not tuned to the past.
 */
import type { Minute } from "../data/india/upstox.js";

export type Signal = { side: "long" | "short"; stop: number; target: number; why: string };
export type Tactic = {
  id: string;
  name: string;
  idea: string;
  /** Called at the start of a share's day; what it returns is called with today's minutes after each completes. */
  start(before: { close: number } | undefined): (bars: readonly Minute[]) => Signal | undefined;
};

const IST_MS = 5.5 * 3_600_000;
/** The minute of India's day a moment falls in: 555 is 09:15. */
export const minuteOf = (t: number) => Math.floor((t + IST_MS) / 60_000) % 1440;
export const OPEN = 9 * 60 + 15;
const at = (hour: number, minute: number) => hour * 60 + minute;
const percent = (value: number) => `${(value * 100).toFixed(2)}%`;

/** The average price of the day so far, weighted by what traded at it. */
function vwapOf() {
  let [money, units] = [0, 0];
  return (bar: Minute) => {
    money += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
    units += bar.volume;
    return units ? money / units : bar.close;
  };
}
/** The high and low of the first `minutes` of the day; undefined until they are over or when the day began late. */
function firstRange(minutes: number) {
  let [high, low] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  return (bars: readonly Minute[]) => {
    const bar = bars.at(-1) as Minute;
    if (minuteOf((bars[0] as Minute).t) > OPEN + 2) return undefined;
    if (minuteOf(bar.t) < OPEN + minutes) {
      high = Math.max(high, bar.high);
      low = Math.min(low, bar.low);
      return undefined;
    }
    return { high, low };
  };
}

const orb: Tactic = {
  id: "orb",
  name: "Opening range breakout",
  idea: "The first 15 minutes set a range; a minute closing outside it before 11:30 is followed, with the stop at the middle of the range and the target twice as far.",
  start() {
    const range = firstRange(15);
    let done = false;
    return (bars) => {
      const found = range(bars);
      const bar = bars.at(-1) as Minute;
      if (!found || done || minuteOf(bar.t) > at(11, 30)) return undefined;
      const width = (found.high - found.low) / (bars[0] as Minute).open;
      if (width < 0.003 || width > 0.02) return undefined;
      const middle = (found.high + found.low) / 2;
      if (bar.close > found.high) {
        done = true;
        return {
          side: "long",
          stop: middle,
          target: bar.close + 2 * (bar.close - middle),
          why: `closed above the first 15 minutes' high ${found.high}`,
        };
      }
      if (bar.close < found.low) {
        done = true;
        return {
          side: "short",
          stop: middle,
          target: bar.close - 2 * (middle - bar.close),
          why: `closed below the first 15 minutes' low ${found.low}`,
        };
      }
      return undefined;
    };
  },
};

const pullback: Tactic = {
  id: "vwap-pullback",
  name: "Pullback to the day's average price",
  idea: "A share that has held above its volume-weighted average price for half an hour and is up on the day is bought when it dips to that average and turns up (10:00 to 14:00); the reverse is sold short.",
  start() {
    const vwap = vwapOf();
    let [above, below, done] = [0, 0, false];
    return (bars) => {
      const bar = bars.at(-1) as Minute;
      const average = vwap(bar);
      const [wasAbove, wasBelow] = [above, below];
      above = bar.close > average ? above + 1 : 0;
      below = bar.close < average ? below + 1 : 0;
      const minute = minuteOf(bar.t);
      if (done || minute < at(10, 0) || minute > at(14, 0)) return undefined;
      const day = bar.close / (bars[0] as Minute).open - 1;
      if (
        wasAbove >= 30 &&
        day > 0.005 &&
        bar.low <= average * 1.0015 &&
        bar.close > average &&
        bar.close > bar.open
      ) {
        done = true;
        const stop = Math.min(bar.low, average) * 0.999;
        return {
          side: "long",
          stop,
          target: bar.close + 2 * (bar.close - stop),
          why: `up ${percent(day)} on the day, dipped to its average price ${average.toFixed(2)} and turned up`,
        };
      }
      if (
        wasBelow >= 30 &&
        day < -0.005 &&
        bar.high >= average * 0.9985 &&
        bar.close < average &&
        bar.close < bar.open
      ) {
        done = true;
        const stop = Math.max(bar.high, average) * 1.001;
        return {
          side: "short",
          stop,
          target: bar.close - 2 * (stop - bar.close),
          why: `down ${percent(day)} on the day, rose to its average price ${average.toFixed(2)} and turned down`,
        };
      }
      return undefined;
    };
  },
};

const revert: Tactic = {
  id: "vwap-revert",
  name: "Back to the day's average price",
  idea: "A share more than 1.5% from its volume-weighted average price (10:30 to 14:30) is traded back toward it once a minute turns, with the stop beyond the last five minutes' extreme.",
  start() {
    const vwap = vwapOf();
    let done = false;
    return (bars) => {
      const bar = bars.at(-1) as Minute;
      const average = vwap(bar);
      const minute = minuteOf(bar.t);
      if (done || minute < at(10, 30) || minute > at(14, 30) || bars.length < 5) return undefined;
      const away = bar.close / average - 1;
      const recent = bars.slice(-5);
      if (away <= -0.015 && bar.close > bar.open) {
        const stop = Math.min(...recent.map((one) => one.low)) * 0.998;
        if (average - bar.close < 1.2 * (bar.close - stop)) return undefined;
        done = true;
        return {
          side: "long",
          stop,
          target: average,
          why: `${percent(away)} from its average price ${average.toFixed(2)} and turning up`,
        };
      }
      if (away >= 0.015 && bar.close < bar.open) {
        const stop = Math.max(...recent.map((one) => one.high)) * 1.002;
        if (bar.close - average < 1.2 * (stop - bar.close)) return undefined;
        done = true;
        return {
          side: "short",
          stop,
          target: average,
          why: `+${percent(away)} from its average price ${average.toFixed(2)} and turning down`,
        };
      }
      return undefined;
    };
  },
};

const gapFade: Tactic = {
  id: "gap-fade",
  name: "Fading the opening gap",
  idea: "A share that opens 1% to 4% away from yesterday's close and then closes a minute beyond the far side of its first 15 minutes (before 11:00) is traded back to yesterday's close.",
  start(before) {
    const range = firstRange(15);
    let done = false;
    return (bars) => {
      const found = range(bars);
      const bar = bars.at(-1) as Minute;
      if (!found || !before || done || minuteOf(bar.t) > at(11, 0)) return undefined;
      const gap = (bars[0] as Minute).open / before.close - 1;
      if (Math.abs(gap) < 0.01 || Math.abs(gap) > 0.04) return undefined;
      if (gap > 0 && bar.close < found.low && bar.close - before.close >= found.high - bar.close) {
        done = true;
        return {
          side: "short",
          stop: found.high,
          target: before.close,
          why: `opened ${percent(gap)} up and fell through its first 15 minutes' low`,
        };
      }
      if (gap < 0 && bar.close > found.high && before.close - bar.close >= bar.close - found.low) {
        done = true;
        return {
          side: "long",
          stop: found.low,
          target: before.close,
          why: `opened ${percent(gap)} down and rose through its first 15 minutes' high`,
        };
      }
      return undefined;
    };
  },
};

const lastHalf: Tactic = {
  id: "last-half",
  name: "The last half hour follows the day",
  idea: "A share more than 0.75% from yesterday's close at 15:00 is followed in that direction until 15:20 (intraday momentum: Gao, Han, Li and Zhou, 2018), with a 0.5% stop.",
  start(before) {
    return (bars) => {
      const bar = bars.at(-1) as Minute;
      if (!before || minuteOf(bar.t) !== at(14, 59)) return undefined;
      const day = bar.close / before.close - 1;
      if (day > 0.0075)
        return {
          side: "long",
          stop: bar.close * 0.995,
          target: bar.close * 1.01,
          why: `up ${percent(day)} on the day at 15:00`,
        };
      if (day < -0.0075)
        return {
          side: "short",
          stop: bar.close * 1.005,
          target: bar.close * 0.99,
          why: `down ${percent(day)} on the day at 15:00`,
        };
      return undefined;
    };
  },
};

export const TACTICS: readonly Tactic[] = [orb, pullback, revert, gapFade, lastHalf];
