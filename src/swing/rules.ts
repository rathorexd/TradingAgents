// SPDX-License-Identifier: Apache-2.0
/**
 * Swing rules: when to buy a share, where its stop goes, and when to sell. Their numbers are the textbook ones and
 * were not chosen by trying which did best on past prices, which would make a backtest worthless.
 */
export type Prices = {
  symbol: string;
  name: string;
  /** Sessions, oldest first; the other lists run alongside. */
  dates: string[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
};
/** A rule over one share: its answers on session `i` use that session's close and what came before, nothing later. */
export type Reading = {
  /** The stop below which the idea is wrong, when session `i` gives a signal to buy at the next open. */
  entry(i: number): { stop: number; why: string } | null;
  /** Why to sell at the next open a share bought on session `since`, if there is a reason. */
  exit(i: number, since: number): string | null;
};
export type Rule = {
  id: string;
  name: string;
  idea: string;
  holds: string;
  read(prices: Prices): Reading;
};

type Line = (number | null)[];

export function sma(values: readonly number[], n: number): Line {
  let sum = 0;
  return values.map((value, i) => {
    sum += value - (i >= n ? (values[i - n] as number) : 0);
    return i >= n - 1 ? sum / n : null;
  });
}
export function ema(values: readonly number[], n: number): Line {
  const seed = sma(values, n);
  let level: number | null = null;
  return values.map((value, i) => {
    level = level === null ? (seed[i] ?? null) : level + (value - level) * (2 / (n + 1));
    return level;
  });
}
/** Wilder's smoothing of `values` from index `from`. */
function wilder(values: readonly number[], n: number, from: number): Line {
  let level: number | null = null;
  let sum = 0;
  return values.map((value, i) => {
    if (i < from) return null;
    if (level === null) {
      sum += value;
      if (i === from + n - 1) level = sum / n;
    } else level = (level * (n - 1) + value) / n;
    return level;
  });
}
export function atr(p: Prices, n = 14): Line {
  const ranges = p.close.map((_, i) => {
    const [high, low, before] = [
      p.high[i] as number,
      p.low[i] as number,
      p.close[i - 1] ?? (p.close[i] as number),
    ];
    return Math.max(high - low, Math.abs(high - before), Math.abs(low - before));
  });
  return wilder(ranges, n, 1);
}
export function rsi(values: readonly number[], n: number): Line {
  const moves = values.map((value, i) => (i ? value - (values[i - 1] as number) : 0));
  const up = wilder(
    moves.map((move) => Math.max(0, move)),
    n,
    1,
  );
  const down = wilder(
    moves.map((move) => Math.max(0, -move)),
    n,
    1,
  );
  return up.map((gain, i) => {
    const loss = down[i];
    if (gain === null || loss === null || loss === undefined) return null;
    return gain + loss === 0 ? 50 : (100 * gain) / (gain + loss);
  });
}
/** The highest (or lowest) of the `n` values before each one, not counting it. */
function extremeBefore(values: readonly number[], n: number, pick: (...of: number[]) => number): Line {
  return values.map((_, i) => (i >= n ? pick(...values.slice(i - n, i)) : null));
}
const fixed = (value: number) => value.toFixed(2);

const breakout: Rule = {
  id: "breakout",
  name: "Breakout",
  idea:
    "Buy a share in a long uptrend (above its 200-day average) that closes above its highest price of 50 days on at least 1.5 times " +
    "its usual volume. Stop 2.5 average daily ranges (ATR) below the close. Sell when it closes below its lowest price of 20 days.",
  holds: "weeks to a few months",
  read(p) {
    const [long, usual, range] = [sma(p.close, 200), sma(p.volume, 50), atr(p)];
    const top = extremeBefore(p.high, 50, Math.max);
    const floor = extremeBefore(p.low, 20, Math.min);
    return {
      entry(i) {
        const [close, volume] = [p.close[i] as number, p.volume[i] as number];
        const [average, high, normal, daily] = [long[i], top[i], usual[i - 1], range[i]];
        if (!average || !high || !normal || !daily) return null;
        if (close <= average || close <= high || volume < 1.5 * normal) return null;
        return {
          stop: close - 2.5 * daily,
          why: `closed at ${fixed(close)}, above its 50-day high ${fixed(high)}, on ${(volume / normal).toFixed(1)}x usual volume`,
        };
      },
      exit(i) {
        const low = floor[i];
        return low && (p.close[i] as number) < low ? `closed below its 20-day low ${fixed(low)}` : null;
      },
    };
  },
};

const pullback: Rule = {
  id: "pullback",
  name: "Pullback",
  idea:
    "Buy a sharp dip in a share whose trend is up (above its 200-day average, the 50-day above the 200-day): 2-day RSI under 10. " +
    "Stop 3 average daily ranges (ATR) below the close. Sell when the 2-day RSI is over 70, or after 10 sessions.",
  holds: "days to two weeks",
  read(p) {
    const [long, middle, fast, range] = [sma(p.close, 200), sma(p.close, 50), rsi(p.close, 2), atr(p)];
    return {
      entry(i) {
        const close = p.close[i] as number;
        const [average, half, strength, daily] = [long[i], middle[i], fast[i], range[i]];
        if (!average || !half || !daily || strength === null || strength === undefined) return null;
        if (close <= average || half <= average || strength >= 10) return null;
        return {
          stop: close - 3 * daily,
          why: `2-day RSI ${strength.toFixed(0)} in an uptrend (200-day average ${fixed(average)})`,
        };
      },
      exit(i, since) {
        const strength = fast[i];
        if (strength && strength > 70) return `bounced: 2-day RSI ${strength.toFixed(0)}`;
        return i - since >= 9 ? "10 sessions are up" : null;
      },
    };
  },
};

const trend: Rule = {
  id: "trend",
  name: "Trend",
  idea:
    "Buy when the 20-day exponential average crosses above the 50-day one while the share is above its 200-day average. " +
    "Stop 3 average daily ranges (ATR) below the close. Sell when it closes below the 50-day exponential average.",
  holds: "weeks to months",
  read(p) {
    const [long, slow, fast, range] = [sma(p.close, 200), ema(p.close, 50), ema(p.close, 20), atr(p)];
    return {
      entry(i) {
        const close = p.close[i] as number;
        const [average, now, base, daily] = [long[i], fast[i], slow[i], range[i]];
        const [then, below] = [fast[i - 1], slow[i - 1]];
        if (!average || !now || !base || !then || !below || !daily) return null;
        if (close <= average || close <= base || now <= base || then > below) return null;
        return {
          stop: close - 3 * daily,
          why: `20-day average ${fixed(now)} crossed above the 50-day ${fixed(base)}`,
        };
      },
      exit(i) {
        const base = slow[i];
        return base && (p.close[i] as number) < base
          ? `closed below its 50-day average ${fixed(base)}`
          : null;
      },
    };
  },
};

const high52: Rule = {
  id: "high52",
  name: "52-week high",
  idea:
    "Buy a share that closes above its highest price of a year (252 sessions) on at least 1.5 times its usual volume, while above its " +
    "200-day average. Stop 3 average daily ranges (ATR) below the close. Sell when it closes below its 50-day average.",
  holds: "weeks to months",
  read(p) {
    const [long, middle, usual, range] = [sma(p.close, 200), sma(p.close, 50), sma(p.volume, 50), atr(p)];
    const top = extremeBefore(p.high, 252, Math.max);
    return {
      entry(i) {
        const [close, volume] = [p.close[i] as number, p.volume[i] as number];
        const [average, high, normal, daily] = [long[i], top[i], usual[i - 1], range[i]];
        if (!average || !high || !normal || !daily) return null;
        if (close <= average || close <= high || volume < 1.5 * normal) return null;
        return {
          stop: close - 3 * daily,
          why: `closed at ${fixed(close)}, above its 52-week high ${fixed(high)}, on ${(volume / normal).toFixed(1)}x usual volume`,
        };
      },
      exit(i) {
        const half = middle[i];
        return half && (p.close[i] as number) < half
          ? `closed below its 50-day average ${fixed(half)}`
          : null;
      },
    };
  },
};

/** Bollinger bands of 20 sessions and 2 deviations: the middle and half the distance between the bands. */
function bands(values: readonly number[]): { middle: Line; reach: Line } {
  const middle = sma(values, 20);
  const reach = values.map((_, i) => {
    const mean = middle[i];
    if (mean === null || mean === undefined) return null;
    let sum = 0;
    for (let k = i - 19; k <= i; k++) sum += ((values[k] as number) - mean) ** 2;
    return 2 * Math.sqrt(sum / 20);
  });
  return { middle, reach };
}

const squeeze: Rule = {
  id: "squeeze",
  name: "Squeeze",
  idea:
    "Buy a share above its 200-day average that closes above its upper Bollinger band (20 days, 2 deviations) within 5 sessions of the " +
    "bands being their narrowest in six months: a quiet share starting to move. Stop 2.5 average daily ranges (ATR) below the close. " +
    "Sell when it closes below its 20-day average.",
  holds: "one to several weeks",
  read(p) {
    const [long, range] = [sma(p.close, 200), atr(p)];
    const { middle, reach } = bands(p.close);
    const width = reach.map((half, i) => (half === null ? null : half / (middle[i] as number)));
    // Whether the bands on a session were narrower than on each of the 126 before it.
    const narrowest = width.map((now, i) => {
      if (now === null || i < 126) return false;
      for (let k = i - 126; k < i; k++) {
        const then = width[k];
        if (then === null || then === undefined || then <= now) return false;
      }
      return true;
    });
    return {
      entry(i) {
        const close = p.close[i] as number;
        const [average, mean, half, daily] = [long[i], middle[i], reach[i], range[i]];
        if (!average || !mean || !half || !daily) return null;
        if (close <= average || close <= mean + half) return null;
        // Only the first close above the band counts, not each day of a run.
        const [meanBefore, halfBefore] = [middle[i - 1], reach[i - 1]];
        if (meanBefore && halfBefore && (p.close[i - 1] as number) > meanBefore + halfBefore) return null;
        if (![1, 2, 3, 4, 5].some((back) => narrowest[i - back])) return null;
        return {
          stop: close - 2.5 * daily,
          why: `closed at ${fixed(close)}, above its upper band ${fixed(mean + half)}, days after its narrowest bands of six months`,
        };
      },
      exit(i) {
        const mean = middle[i];
        return mean && (p.close[i] as number) < mean
          ? `closed below its 20-day average ${fixed(mean)}`
          : null;
      },
    };
  },
};

const momentum: Rule = {
  id: "momentum",
  name: "Momentum dip",
  idea:
    "Buy a strong share (up 30% or more in six months, above its 50-day average, that above the 200-day) on the day it dips to its " +
    "20-day exponential average and closes back above it and above the day before's high. Stop 2.5 average daily ranges (ATR) below " +
    "the close. Sell when it closes below its 50-day average.",
  holds: "weeks to a few months",
  read(p) {
    const [long, middle, fast, range] = [sma(p.close, 200), sma(p.close, 50), ema(p.close, 20), atr(p)];
    return {
      entry(i) {
        const [close, low] = [p.close[i] as number, p.low[i] as number];
        const [average, half, quick, daily] = [long[i], middle[i], fast[i], range[i]];
        const [before, highBefore] = [p.close[i - 126], p.high[i - 1]];
        if (!average || !half || !quick || !daily || !before || !highBefore) return null;
        if (close / before < 1.3 || close <= half || half <= average) return null;
        if (low > quick || close <= quick || close <= highBefore) return null;
        return {
          stop: close - 2.5 * daily,
          why: `up ${((close / before - 1) * 100).toFixed(0)}% in six months, dipped to its 20-day average ${fixed(quick)} and closed above the day before's high`,
        };
      },
      exit(i) {
        const half = middle[i];
        return half && (p.close[i] as number) < half
          ? `closed below its 50-day average ${fixed(half)}`
          : null;
      },
    };
  },
};

const gap: Rule = {
  id: "gap",
  name: "Gap up",
  idea:
    "Buy a share above its 200-day average that opens 4% or more above the last close on at least 3 times its usual volume and closes " +
    "in the top third of the day's range: news the market keeps buying. Stop at the day's low. Sell when it closes below its 20-day " +
    "exponential average.",
  holds: "weeks",
  read(p) {
    const [long, fast, usual] = [sma(p.close, 200), ema(p.close, 20), sma(p.volume, 50)];
    return {
      entry(i) {
        const [open, high, low, close] = [
          p.open[i] as number,
          p.high[i] as number,
          p.low[i] as number,
          p.close[i] as number,
        ];
        const [average, normal, before] = [long[i], usual[i - 1], p.close[i - 1]];
        if (!average || !normal || !before || !(high > low)) return null;
        if (close <= average || open < before * 1.04 || (p.volume[i] as number) < 3 * normal) return null;
        if (close < open || close < low + ((high - low) * 2) / 3) return null;
        return {
          stop: low,
          why: `opened ${((open / before - 1) * 100).toFixed(1)}% up on ${((p.volume[i] as number) / normal).toFixed(1)}x usual volume and closed near its high ${fixed(high)}`,
        };
      },
      exit(i) {
        const quick = fast[i];
        return quick && (p.close[i] as number) < quick
          ? `closed below its 20-day average ${fixed(quick)}`
          : null;
      },
    };
  },
};

/** How far each close stands from its `n`-session mean, in standard deviations of those sessions. */
export function zscore(values: readonly number[], n: number): Line {
  const mean = sma(values, n);
  return values.map((value, i) => {
    const centre = mean[i];
    if (centre === null || centre === undefined) return null;
    let sum = 0;
    for (let k = i - n + 1; k <= i; k++) sum += ((values[k] as number) - centre) ** 2;
    const deviation = Math.sqrt(sum / n);
    return deviation ? (value - centre) / deviation : 0;
  });
}

const reversion: Rule = {
  id: "reversion",
  name: "Mean reversion",
  idea:
    "Buy a share in a long uptrend (above its 200-day average) that closes 2 standard deviations or more below its 20-day mean: a " +
    "statistical stretch that tends to snap back. Stop 3 average daily ranges (ATR) below the close. Sell when it closes back at its " +
    "20-day mean, or after 10 sessions.",
  holds: "days to two weeks",
  read(p) {
    const [long, middle, far, range] = [sma(p.close, 200), sma(p.close, 20), zscore(p.close, 20), atr(p)];
    return {
      entry(i) {
        const close = p.close[i] as number;
        const [average, z, daily] = [long[i], far[i], range[i]];
        if (!average || !daily || z === null || z === undefined) return null;
        if (close <= average || z > -2) return null;
        return {
          stop: close - 3 * daily,
          why: `closed ${(-z).toFixed(1)} standard deviations below its 20-day mean, in an uptrend (200-day average ${fixed(average)})`,
        };
      },
      exit(i, since) {
        const mean = middle[i];
        if (mean && (p.close[i] as number) >= mean) return `closed back at its 20-day mean ${fixed(mean)}`;
        return i - since >= 10 ? "10 sessions have passed" : null;
      },
    };
  },
};

const expansion: Rule = {
  id: "expansion",
  name: "Volatility breakout",
  idea:
    "Buy a share above its 200-day average on the day its range is at least twice its average daily range (ATR), it closes up more " +
    "than one ATR and in the top quarter of the day: volatility expanding upward. Stop 2 ATR below the close. Sell when it closes " +
    "below its lowest price of 10 days.",
  holds: "weeks",
  read(p) {
    const [long, range] = [sma(p.close, 200), atr(p, 20)];
    const floor = extremeBefore(p.low, 10, Math.min);
    return {
      entry(i) {
        const [high, low, close] = [p.high[i] as number, p.low[i] as number, p.close[i] as number];
        const [average, usual, before] = [long[i], range[i - 1], p.close[i - 1]];
        if (!average || !usual || !before || close <= average) return null;
        if (high - low < 2 * usual || close - before < usual || close < low + (high - low) * 0.75)
          return null;
        return {
          stop: close - 2 * usual,
          why: `a range of ${((high - low) / usual).toFixed(1)} times its usual, closing up ${fixed(close - before)} near the high`,
        };
      },
      exit(i) {
        const low = floor[i];
        return low && (p.close[i] as number) < low ? `closed below its 10-day low ${fixed(low)}` : null;
      },
    };
  },
};

export const RULES: readonly Rule[] = [
  breakout,
  pullback,
  trend,
  high52,
  squeeze,
  momentum,
  gap,
  reversion,
  expansion,
];

/** How strong a share has been: its change over 126 sessions, which ranks signals when there are too many. */
export function strengthOf(p: Prices, i: number): number {
  const before = p.close[i - 126];
  return before ? (p.close[i] as number) / before - 1 : Number.NEGATIVE_INFINITY;
}

/** How trades are sized: what a stop may cost, and how much goes into one share. */
export const SIZING = { risk: 0.01, position: 0.2, most: 8 } as const;

/** Shares to buy at `price` so that a fall to `stop` costs the risk allowed, within the largest position. */
export function sharesFor(
  equity: number,
  price: number,
  stop: number,
  position: number = SIZING.position,
): number {
  if (!(price > stop) || !(equity > 0)) return 0;
  return Math.max(
    0,
    Math.floor(Math.min((equity * SIZING.risk) / (price - stop), (equity * position) / price)),
  );
}
