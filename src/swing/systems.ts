// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Whole-portfolio systems tested on past prices beside the swing rules: a momentum rotation that a market regime
 * switches on and off, pairs trading on cointegrated shares, and a Bayesian allocation among all of them.
 * Each gives the value of ₹1 at every session's close, the start first, after costs.
 */
import type { Member } from "./backtest.js";
import { type Prices, sma } from "./rules.js";

/** What a purchase or a sale of shares costs, charges and spread together; and one leg of a pair, in futures. */
const COST = { shares: 0.0022, futures: 0.0006 };

type Desk = { prices: Prices; at: Map<string, number> }[];
const deskOf = (shares: readonly Prices[]): Desk =>
  shares.map((prices) => ({ prices, at: new Map(prices.dates.map((date, i) => [date, i])) }));

export const ROTATION = { held: 20, long: 252, skip: 21, calm: 0.25 };

/**
 * Regime-switching momentum: on each month's first session, when the regime is on (the index above its 200-day
 * average and its 20-session volatility under 25% a year, both as of the close before), hold in equal parts the 20
 * members that rose most over the year before the last month; when it is off, hold cash.
 */
export function rotation(
  shares: readonly Prices[],
  index: Prices,
  calendar: readonly string[],
  member: Member,
): number[] {
  const desk = deskOf(shares);
  const where = new Map(index.dates.map((date, i) => [date, i]));
  const trend = sma(index.close, 200);
  const calm = (m: number) => {
    if (m < 21) return false;
    let sum = 0;
    for (let k = m - 19; k <= m; k++)
      sum += Math.log((index.close[k] as number) / (index.close[k - 1] as number)) ** 2;
    return Math.sqrt((sum / 20) * 252) < ROTATION.calm;
  };
  let cash = 1;
  let holding = new Map<number, number>();
  const last = new Map<number, number>();
  const curve = [1];
  calendar.forEach((date, day) => {
    const first = day > 0 && date.slice(0, 7) !== (calendar[day - 1] as string).slice(0, 7);
    if (first) {
      const m = (where.get(date) as number) - 1;
      const on = Boolean(trend[m] && (index.close[m] as number) > (trend[m] as number) && calm(m));
      const ranked = on
        ? desk
            .flatMap(({ prices, at }, k) => {
              const i = at.get(date);
              if (i === undefined || i - 1 - ROTATION.long < 0 || !member(prices.symbol, date)) return [];
              const rose =
                (prices.close[i - 1 - ROTATION.skip] as number) /
                  (prices.close[i - 1 - ROTATION.long] as number) -
                1;
              return [{ k, rose, open: prices.open[i] as number }];
            })
            .sort((a, b) => b.rose - a.rose)
            .slice(0, ROTATION.held)
        : [];
      // At the open: what is held is valued, and changed to the new holding, paying for what changes hands.
      let worth = cash;
      const value = new Map<number, number>();
      for (const [k, quantity] of holding) {
        const i = desk[k]?.at.get(date);
        const price = i === undefined ? (last.get(k) as number) : (desk[k]?.prices.open[i] as number);
        value.set(k, quantity * price);
        worth += quantity * price;
      }
      const target = new Map(ranked.map((one) => [one.k, worth / ROTATION.held]));
      let traded = 0;
      for (const k of new Set([...value.keys(), ...target.keys()]))
        traded += Math.abs((target.get(k) ?? 0) - (value.get(k) ?? 0));
      worth -= traded * COST.shares;
      holding = new Map(ranked.map((one) => [one.k, worth / ROTATION.held / one.open]));
      cash = worth - ranked.length * (worth / ROTATION.held);
    }
    let worth = cash;
    for (const [k, quantity] of holding) {
      const i = desk[k]?.at.get(date);
      if (i !== undefined) last.set(k, desk[k]?.prices.close[i] as number);
      worth += quantity * (last.get(k) ?? 0);
    }
    curve.push(worth);
  });
  return curve;
}

export const PAIRS = {
  formation: 252,
  trading: 126,
  among: 60,
  most: 10,
  enter: 2,
  leave: 0.5,
  stop: 4,
  each: 0.05,
  test: -3.5,
};

/** The Dickey-Fuller statistic of `series`: strongly negative when it keeps returning to its mean. */
export function dickeyFuller(series: readonly number[]): number {
  const n = series.length - 1;
  if (n < 20) return 0;
  const mean = series.reduce((sum, one) => sum + one, 0) / series.length;
  let [xx, xy] = [0, 0];
  for (let t = 1; t <= n; t++) {
    const x = (series[t - 1] as number) - mean;
    xx += x * x;
    xy += x * ((series[t] as number) - (series[t - 1] as number));
  }
  if (!xx) return 0;
  const slope = xy / xx;
  let errors = 0;
  for (let t = 1; t <= n; t++)
    errors +=
      ((series[t] as number) - (series[t - 1] as number) - slope * ((series[t - 1] as number) - mean)) ** 2;
  const deviation = Math.sqrt(errors / (n - 1) / xx);
  return deviation ? slope / deviation : 0;
}

/**
 * Statistical arbitrage by pairs: every half year, among the 60 most traded members, the pairs whose log prices
 * moved together over the year before (the spread from a regression passes a Dickey-Fuller test) are found, at most
 * ten and each share in one pair only. For the next half year a pair is opened when its spread is 2 standard
 * deviations from its mean (the dear one sold, the cheap one bought, in equal rupees, 5% of the account a leg),
 * closed at half a deviation, and cut at 4. A share is sold short through its future, so this is not for the paper
 * account; the hedge ratio is the regression's, not a Kalman filter's.
 */
export function pairs(shares: readonly Prices[], calendar: readonly string[], member: Member): number[] {
  const desk = deskOf(shares);
  type Pair = { a: number; b: number; beta: number; alpha: number; deviation: number; side: number };
  let live: Pair[] = [];
  let worth = 1;
  const curve = [1];
  const log = (k: number, date: string) => {
    const i = desk[k]?.at.get(date);
    return i === undefined ? null : Math.log(desk[k]?.prices.close[i] as number);
  };
  calendar.forEach((date, day) => {
    // The day's change of what is open, by yesterday's positions.
    if (day > 0) {
      const before = calendar[day - 1] as string;
      for (const pair of live) {
        if (!pair.side) continue;
        const [a1, a0, b1, b0] = [
          log(pair.a, date),
          log(pair.a, before),
          log(pair.b, date),
          log(pair.b, before),
        ];
        if (a1 === null || a0 === null || b1 === null || b0 === null) continue;
        worth += pair.side * PAIRS.each * worth * (Math.exp(a1 - a0) - Math.exp(b1 - b0));
      }
    }
    if (day >= PAIRS.formation && (day - PAIRS.formation) % PAIRS.trading === 0) {
      // What is open is closed, and the pairs are found anew from the year before.
      worth -= live.filter((one) => one.side).length * 2 * PAIRS.each * worth * COST.futures;
      const window = calendar.slice(day - PAIRS.formation, day);
      const candidates = desk
        .flatMap(({ prices, at }, k) => {
          if (!member(prices.symbol, date)) return [];
          const series: number[] = [];
          let turnover = 0;
          for (const one of window) {
            const i = at.get(one);
            if (i === undefined) return [];
            series.push(Math.log(prices.close[i] as number));
            turnover += (prices.close[i] as number) * (prices.volume[i] as number);
          }
          return [{ k, series, turnover }];
        })
        .sort((x, y) => y.turnover - x.turnover)
        .slice(0, PAIRS.among);
      const found: (Pair & { statistic: number })[] = [];
      for (let x = 0; x < candidates.length; x++)
        for (let y = x + 1; y < candidates.length; y++) {
          const [a, b] = [candidates[x], candidates[y]] as [
            (typeof candidates)[number],
            (typeof candidates)[number],
          ];
          const n = a.series.length;
          const [ma, mb] = [a.series.reduce((s, v) => s + v, 0) / n, b.series.reduce((s, v) => s + v, 0) / n];
          let [vb, cab] = [0, 0];
          for (let t = 0; t < n; t++) {
            vb += ((b.series[t] as number) - mb) ** 2;
            cab += ((a.series[t] as number) - ma) * ((b.series[t] as number) - mb);
          }
          const beta = vb ? cab / vb : 0;
          if (beta < 0.3 || beta > 3) continue;
          const alpha = ma - beta * mb;
          const spread = a.series.map((value, t) => value - alpha - beta * (b.series[t] as number));
          const statistic = dickeyFuller(spread);
          if (statistic > PAIRS.test) continue;
          const deviation = Math.sqrt(spread.reduce((s, v) => s + v * v, 0) / n);
          if (deviation) found.push({ a: a.k, b: b.k, beta, alpha, deviation, side: 0, statistic });
        }
      const used = new Set<number>();
      live = [];
      for (const one of found.sort((x, y) => x.statistic - y.statistic)) {
        if (live.length >= PAIRS.most) break;
        if (used.has(one.a) || used.has(one.b)) continue;
        used.add(one.a).add(one.b);
        live.push(one);
      }
    }
    // The close: each pair's spread decides tomorrow's position.
    for (const pair of live) {
      const [a, b] = [log(pair.a, date), log(pair.b, date)];
      if (a === null || b === null) continue;
      const z = (a - pair.alpha - pair.beta * b) / pair.deviation;
      const next =
        pair.side === 0
          ? Math.abs(z) >= PAIRS.enter && Math.abs(z) < PAIRS.stop
            ? -Math.sign(z)
            : 0
          : Math.abs(z) <= PAIRS.leave || Math.abs(z) >= PAIRS.stop
            ? 0
            : pair.side;
      if (next !== pair.side) worth -= 2 * PAIRS.each * worth * COST.futures;
      pair.side = next;
    }
    curve.push(worth);
  });
  return curve;
}

export const BAYES = { least: 252, prior: 0.0004 };

/**
 * Bayesian selection among strategies: each month, every strategy's mean daily return so far is shrunk toward zero
 * (a normal prior that an edge of more than 10% a year is unlikely), and next month's money goes to those whose
 * shrunk mean is positive, in proportion to it over their variance; when none is positive it all stays in cash, as it does
 * for the first year. The curves share one calendar.
 */
export function bayesian(curves: readonly (readonly number[])[]): { curve: number[]; weights: number[] } {
  const days = (curves[0]?.length ?? 1) - 1;
  const change = (c: readonly number[], t: number) => (c[t] as number) / (c[t - 1] as number) - 1;
  let weights = curves.map(() => 0);
  let worth = 1;
  const curve = [1];
  for (let t = 1; t <= days; t++) {
    if (t > BAYES.least && (t - 1) % 21 === 0) {
      const scores = curves.map((c) => {
        const n = t - 1;
        let [sum, squares] = [0, 0];
        for (let k = 1; k <= n; k++) {
          const r = change(c, k);
          sum += r;
          squares += r * r;
        }
        const mean = sum / n;
        const variance = Math.max(1e-10, squares / n - mean * mean);
        // The posterior mean of a normal mean under a normal prior at zero.
        const posterior = (mean * n) / variance / (n / variance + 1 / BAYES.prior ** 2);
        return Math.max(0, posterior) / variance;
      });
      const total = scores.reduce((sum, one) => sum + one, 0);
      weights = total ? scores.map((one) => one / total) : curves.map(() => 0);
    }
    worth *= 1 + curves.reduce((sum, c, k) => sum + (weights[k] as number) * change(c, t), 0);
    curve.push(worth);
  }
  return { curve, weights };
}

export type RotationNow = {
  date: string;
  /** Whether the regime lets it hold shares, and the two things that decide it. */
  on: boolean;
  aboveAverage: boolean;
  volatility: number;
  picks: { symbol: string; name: string; close: number; rose: number; volatility: number }[];
};

/** What the rotation would hold after the last close: the regime, and the strongest members. */
export function rotationNow(shares: readonly Prices[], index: Prices, member: Member): RotationNow {
  const m = index.dates.length - 1;
  const date = index.dates[m] as string;
  const average = sma(index.close, 200)[m];
  const yearly = (closes: readonly number[], i: number) => {
    let sum = 0;
    for (let k = i - 19; k <= i; k++) sum += Math.log((closes[k] as number) / (closes[k - 1] as number)) ** 2;
    return Math.sqrt((sum / 20) * 252);
  };
  const volatility = yearly(index.close, m);
  const aboveAverage = Boolean(average && (index.close[m] as number) > average);
  const picks = shares
    .flatMap((p) => {
      const i = p.dates.length - 1;
      if (p.dates[i] !== date || i - ROTATION.long < 0 || !member(p.symbol, date)) return [];
      return [
        {
          symbol: p.symbol,
          name: p.name,
          close: p.close[i] as number,
          rose: (p.close[i - ROTATION.skip] as number) / (p.close[i - ROTATION.long] as number) - 1,
          volatility: yearly(p.close, i),
        },
      ];
    })
    .sort((a, b) => b.rose - a.rose)
    .slice(0, ROTATION.held);
  return { date, on: aboveAverage && volatility < ROTATION.calm, aboveAverage, volatility, picks };
}
