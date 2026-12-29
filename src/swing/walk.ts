// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Honest tests of the swing rules: a list of shares as it stood at the time, the rules chosen on past years and
 * judged on the year after, and how likely a result is to be luck.
 */
import { backtest, type Member, type Result } from "./backtest.js";
import type { Prices, Rule } from "./rules.js";

/** A rule is worth following when it made money and won this many rupees for each one lost. */
export const WORTH = 1.5;
export const worthy = (result: Pick<Result, "own" | "profitFactor">): boolean =>
  result.own.yearly > 0 && (result.profitFactor ?? 0) >= WORTH;

/** The list "top200": each month, the shares that traded most (rupees a day) over the half year before it. */
export const TOP = { count: 200, sessions: 126, price: 20 };

/**
 * Who belongs to the `count` most traded shares in each month, decided from the sessions before that month only.
 * It answers for a symbol and a date; a month with no data before it has no members.
 */
export function mostTraded(shares: readonly Prices[], count = TOP.count): Member & { ever: Set<string> } {
  const months = new Map<string, Set<string>>();
  const all = [...new Set(shares.flatMap((one) => one.dates.map((date) => date.slice(0, 7))))].sort();
  // Each share's place in time, walked forward once.
  const cursor = shares.map(() => 0);
  for (const month of all) {
    const ranked: { symbol: string; turnover: number }[] = [];
    shares.forEach((p, k) => {
      let i = cursor[k] as number;
      while (i < p.dates.length && (p.dates[i] as string) < month) i++;
      cursor[k] = i;
      // i is the first session of the month or later: the sessions before it are what was known.
      if (i < TOP.sessions || (p.close[i - 1] as number) < TOP.price) return;
      let sum = 0;
      for (let j = i - TOP.sessions; j < i; j++) sum += (p.close[j] as number) * (p.volume[j] as number);
      ranked.push({ symbol: p.symbol, turnover: sum / TOP.sessions });
    });
    ranked.sort((a, b) => b.turnover - a.turnover);
    months.set(month, new Set(ranked.slice(0, count).map((one) => one.symbol)));
  }
  const member: Member = (symbol, date) => months.get(date.slice(0, 7))?.has(symbol) ?? false;
  // Those that were members in some month: the rest need not be looked at.
  return Object.assign(member, { ever: new Set([...months.values()].flatMap((one) => [...one])) });
}

const normal = (x: number) => {
  // Abramowitz and Stegun 7.1.26.
  const t = 1 / (1 + 0.3275911 * Math.abs(x / Math.SQRT2));
  const erf =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp((-x * x) / 2);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
};
/** The inverse of the normal distribution (Acklam's approximation). */
export function normalInverse(p: number): number {
  // A polynomial by Horner's rule, the highest power first.
  const poly = (terms: readonly number[], x: number) => terms.reduce((sum, term) => sum * x + term, 0);
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572, 1,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968,
    2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416, 1];
  if (p < 0.02425) {
    const q = Math.sqrt(-2 * Math.log(p));
    return poly(c, q) / poly(d, q);
  }
  if (p > 1 - 0.02425) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -poly(c, q) / poly(d, q);
  }
  const q = p - 0.5;
  return (poly(a, q * q) * q) / poly(b, q * q);
}

export type Luck = {
  /** The Sharpe ratio of a year, from the daily changes. */
  sharpe: number;
  /** The chance that the true ratio is above zero (probabilistic Sharpe ratio). */
  real: number;
  /** The same against the best that `trials` worthless rules would show by chance (deflated Sharpe ratio); null for one trial. */
  deflated: number | null;
};

/**
 * How far the account values `daily` can be trusted (Bailey and Lopez de Prado, 2012 and 2014). `others` are the
 * yearly Sharpe ratios of every rule tried alongside, this one included: the more were tried, and the more they
 * differ, the higher the best of them stands by luck alone.
 */
export function luckOf(daily: readonly number[], others: readonly number[] = []): Luck | null {
  const returns = daily.slice(1).map((value, i) => value / (daily[i] as number) - 1);
  const n = returns.length;
  if (n < 30) return null;
  const mean = returns.reduce((sum, one) => sum + one, 0) / n;
  const moment = (power: number) => returns.reduce((sum, one) => sum + (one - mean) ** power, 0) / n;
  const spread = Math.sqrt(moment(2));
  if (!spread) return null;
  const sharpe = mean / Math.sqrt(moment(2) * (n / (n - 1)));
  const [skew, kurtosis] = [moment(3) / spread ** 3, moment(4) / spread ** 4];
  const doubt = Math.sqrt(Math.max(1e-12, 1 - skew * sharpe + ((kurtosis - 1) / 4) * sharpe ** 2));
  const against = (bar: number) => normal(((sharpe - bar) * Math.sqrt(n - 1)) / doubt);
  let deflated: number | null = null;
  const trials = others.length;
  if (trials > 1) {
    // The ratios tried, as daily ones; the best of that many worthless rules is expected this high.
    const each = others.map((one) => one / Math.sqrt(252));
    const centre = each.reduce((sum, one) => sum + one, 0) / trials;
    const variance = each.reduce((sum, one) => sum + (one - centre) ** 2, 0) / (trials - 1);
    const euler = 0.5772156649;
    const best =
      Math.sqrt(variance) *
      ((1 - euler) * normalInverse(1 - 1 / trials) + euler * normalInverse(1 - 1 / (trials * Math.E)));
    deflated = against(best);
  }
  return { sharpe: sharpe * Math.sqrt(252), real: against(0), deflated };
}

export type WalkYear = {
  year: string;
  /** The rules that passed on the years before, and what each rule then did in this year. */
  chosen: string[];
  rules: { rule: string; chosen: boolean; made: number }[];
  /** The chosen rules in equal parts (cash when none passed), all rules in equal parts, the list held, the index. */
  followed: number;
  every: number;
  held: number;
  index: number;
};

/**
 * The rules chosen as the watcher chooses them, but only from the `lookback` years before each year, and then
 * traded in that year: what choosing by a backtest was worth on prices the choice had not seen. Each year starts
 * afresh with what is open at its end valued at the close.
 */
export function walkForward(
  rules: readonly Rule[],
  shares: readonly Prices[],
  index: Prices,
  from: string,
  lookback = 3,
  member?: Member,
): WalkYear[] {
  const years = [...new Set(index.dates.filter((date) => date >= from).map((date) => date.slice(0, 4)))];
  const found: WalkYear[] = [];
  const options = (to: string) => ({ to, ...(member ? { member } : {}) });
  // Each rule reads a share's prices once, however many years it is then tried on.
  const once = rules.map((rule): Rule => {
    const read = new WeakMap<Prices, ReturnType<Rule["read"]>>();
    return {
      ...rule,
      read(prices) {
        const known = read.get(prices) ?? rule.read(prices);
        read.set(prices, known);
        return known;
      },
    };
  });
  for (const year of years.slice(lookback)) {
    const start = `${Number(year) - lookback}-01-01`;
    if (start < `${from.slice(0, 4)}-01-01`) continue;
    let tried: { rule: Rule; before: Result; after: Result }[];
    try {
      tried = once.map((rule) => ({
        rule,
        before: backtest(rule, shares, index, start, 1_000_000, options(`${Number(year) - 1}-12-31`)),
        after: backtest(rule, shares, index, `${year}-01-01`, 1_000_000, options(`${year}-12-31`)),
      }));
    } catch {
      // Too few sessions in a year at either end: it is left out.
      continue;
    }
    const chosen = tried.filter((one) => worthy(one.before));
    const mean = (of: typeof tried) =>
      of.length ? of.reduce((sum, one) => sum + one.after.own.growth, 0) / of.length : 0;
    const any = tried[0]?.after;
    found.push({
      year,
      chosen: chosen.map((one) => one.rule.id),
      rules: tried.map((one) => ({
        rule: one.rule.id,
        chosen: chosen.includes(one),
        made: one.after.own.growth,
      })),
      followed: mean(chosen),
      every: mean(tried),
      held: any?.held.growth ?? 0,
      index: any?.index.growth ?? 0,
    });
  }
  return found;
}
