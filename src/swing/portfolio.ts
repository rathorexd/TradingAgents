// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Monthly portfolios of shares chosen by a ranking (momentum, low volatility, or both), with a market regime that
 * can send them to cash: one engine for testing a configuration on the past and for naming what it holds now.
 * Every choice made on a session uses the closes before it, nothing later.
 */
import type { Prices } from "./rules.js";

export type Config = {
  /** What members are ranked by: the rise over `look` sessions (leaving out the last `skip`), that rise per unit of volatility, low volatility alone, or momentum and low volatility together. */
  signal: "mom" | "riskmom" | "lowvol" | "momlowvol";
  look: number;
  skip: number;
  /** How many shares are held. */
  hold: number;
  /** Only shares above their own 200-session average. */
  trend: boolean;
  /** When to hold shares at all: always, the index above its 200-session average, or that and its volatility under 25%. */
  regime: "none" | "trend" | "calm";
  /** Equal parts, or smaller parts of the more volatile. */
  weight: "equal" | "risk";
  /** The portfolio's volatility a year to be scaled down to, when its own recent volatility is above it; null for none. */
  target: number | null;
};
export const nameOf = (c: Config) =>
  `${c.signal}${c.signal === "lowvol" ? "" : `${c.look}/${c.skip}`} top${c.hold} ${c.trend ? "above200 " : ""}regime:${c.regime} ${c.weight}${c.target ? ` vol${Math.round(c.target * 100)}` : ""}`;

export type Panel = {
  calendar: string[];
  index: Float64Array;
  shares: { symbol: string; name: string; open: Float64Array; close: Float64Array; fill: Float64Array }[];
  /** The members of each month ("2026-12"), as places in `shares`. */
  members: Map<string, number[]>;
};

/** What buying or selling costs, of the value traded: charges and spread. */
export const COST = 0.0022;
const VOL_SESSIONS = 126;

/** A panel from each share's own days: aligned to the index's calendar, the last close carried over days without one. */
export function panelOf(
  calendar: readonly string[],
  index: readonly number[],
  shares: readonly Pick<Prices, "symbol" | "name" | "dates" | "open" | "close">[],
  member: (symbol: string, date: string) => boolean,
): Panel {
  const at = new Map(calendar.map((date, i) => [date, i]));
  const size = calendar.length;
  const built = shares.map((p) => {
    const [open, close, fill] = [
      new Float64Array(size).fill(Number.NaN),
      new Float64Array(size).fill(Number.NaN),
      new Float64Array(size).fill(Number.NaN),
    ];
    p.dates.forEach((date, i) => {
      const t = at.get(date);
      if (t === undefined) return;
      open[t] = p.open[i] as number;
      close[t] = p.close[i] as number;
    });
    let last = Number.NaN;
    for (let t = 0; t < size; t++) {
      if (!Number.isNaN(close[t] as number)) last = close[t] as number;
      fill[t] = last;
    }
    return { symbol: p.symbol, name: p.name, open, close, fill };
  });
  const members = new Map<string, number[]>();
  for (const month of new Set(calendar.map((date) => date.slice(0, 7))))
    members.set(
      month,
      built.flatMap((one, k) => (member(one.symbol, `${month}-15`) ? [k] : [])),
    );
  return { calendar: [...calendar], index: Float64Array.from(index), shares: built, members };
}

const volatilityOf = (series: Float64Array, u: number, n: number): number => {
  let [sum, squares, count] = [0, 0, 0];
  for (let t = u - n + 1; t <= u; t++) {
    const [now, before] = [series[t] as number, series[t - 1] as number];
    if (!(now > 0) || !(before > 0)) return Number.NaN;
    const move = Math.log(now / before);
    sum += move;
    squares += move * move;
    count++;
  }
  const mean = sum / count;
  return Math.sqrt(Math.max(0, squares / count - mean * mean) * 252);
};

/** Whether the regime of `config` lets shares be held, by the index's closes through `u`. */
export function regimeOn(panel: Panel, config: Config, u: number): boolean {
  if (config.regime === "none") return true;
  if (u < 200) return false;
  let sum = 0;
  for (let t = u - 199; t <= u; t++) sum += panel.index[t] as number;
  if (!((panel.index[u] as number) > sum / 200)) return false;
  return config.regime === "trend" || volatilityOf(panel.index, u, 20) < 0.25;
}

/**
 * The portfolio for session `t` (which may be the one after the panel's last), decided from the closes through
 * `t - 1`: each share's part of the account, adding up to 1 at most; the rest is cash.
 */
export function targetsAt(panel: Panel, config: Config, t: number): Map<number, number> {
  const u = t - 1;
  const month = (panel.calendar[t] ?? panel.calendar[u] ?? "").slice(0, 7);
  const found = new Map<number, number>();
  if (u < Math.max(config.look, 200, VOL_SESSIONS) + 1 || !regimeOn(panel, config, u)) return found;
  const scored: { k: number; mom: number; vol: number }[] = [];
  // A month after the panel's last has the last month's members: the list is rebuilt monthly from the past.
  const members = panel.members.get(month) ?? [...panel.members.values()].at(-1) ?? [];
  for (const k of members) {
    const fill = (panel.shares[k] as Panel["shares"][number]).fill;
    const [near, far, now] = [
      fill[u - config.skip] as number,
      fill[u - config.look] as number,
      fill[u] as number,
    ];
    if (!(near > 0) || !(far > 0) || !(now > 0)) continue;
    const vol = volatilityOf(fill, u, VOL_SESSIONS);
    if (!(vol > 0)) continue;
    if (config.trend) {
      let sum = 0;
      for (let s = u - 199; s <= u; s++) sum += fill[s] as number;
      if (!(now > sum / 200)) continue;
    }
    const mom = near / far - 1;
    // What has fallen is not held for its momentum.
    if (config.signal !== "lowvol" && mom <= 0) continue;
    scored.push({ k, mom, vol });
  }
  const place = (pick: (one: (typeof scored)[number]) => number) => {
    const order = [...scored].sort((a, b) => pick(b) - pick(a));
    return new Map(order.map((one, i) => [one.k, i / Math.max(1, order.length - 1)]));
  };
  const [byMom, byCalm] = [place((one) => one.mom), place((one) => -one.vol)];
  const score = (one: (typeof scored)[number]) =>
    config.signal === "mom"
      ? one.mom
      : config.signal === "riskmom"
        ? one.mom / one.vol
        : config.signal === "lowvol"
          ? -one.vol
          : -((byMom.get(one.k) as number) + (byCalm.get(one.k) as number));
  const chosen = scored.sort((a, b) => score(b) - score(a)).slice(0, config.hold);
  if (!chosen.length) return found;
  const filled = chosen.length / config.hold;
  const inverse = chosen.reduce((sum, one) => sum + 1 / one.vol, 0);
  for (const one of chosen)
    found.set(one.k, config.weight === "equal" ? 1 / config.hold : (filled * (1 / one.vol)) / inverse);
  return found;
}

/**
 * `config` traded from session `from`: the account's change each day (the first is 0), after costs. The portfolio
 * is set on each month's first session at the open.
 */
export function runConfig(
  panel: Panel,
  config: Config,
  from: number,
  /** For stress tests: another cost, and the portfolio set on a later session of the month than the first. */
  { cost = COST, day = 0 }: { cost?: number; day?: number } = {},
): Float64Array {
  const size = panel.calendar.length;
  const made = new Float64Array(size - from);
  let holding = new Map<number, number>();
  let cash = 1;
  let scale = 1;
  // The unscaled portfolio's own changes, by which the volatility target scales it.
  const raw: number[] = [];
  for (let t = Math.max(1, from); t < size; t++) {
    let before = cash;
    for (const value of holding.values()) before += value;
    const month = (panel.calendar[t] as string).slice(0, 7);
    const first =
      (panel.calendar[t - day] as string | undefined)?.slice(0, 7) === month &&
      (panel.calendar[t - day - 1] as string | undefined)?.slice(0, 7) !== month;
    let rawChange = 0;
    let invested = 0;
    for (const value of holding.values()) invested += value;
    if (first) {
      // Overnight on what was held, then the new portfolio at the open, then the day on that.
      for (const [k, value] of holding) {
        const share = panel.shares[k] as Panel["shares"][number];
        const open = share.open[t] as number;
        const gap = open > 0 ? open / (share.fill[t - 1] as number) - 1 : 0;
        rawChange += invested ? (value / invested) * gap : 0;
        holding.set(k, value * (1 + gap));
      }
      let worth = cash;
      for (const value of holding.values()) worth += value;
      if (config.target && raw.length >= 60) {
        const recent = raw.slice(-60);
        const mean = recent.reduce((sum, one) => sum + one, 0) / 60;
        const vol = Math.sqrt((recent.reduce((sum, one) => sum + (one - mean) ** 2, 0) / 60) * 252);
        scale = vol > config.target ? config.target / vol : 1;
      }
      const targets = targetsAt(panel, config, t);
      let traded = 0;
      const next = new Map<number, number>();
      for (const [k, weight] of targets) next.set(k, weight * scale * worth);
      for (const k of new Set([...holding.keys(), ...next.keys()]))
        traded += Math.abs((next.get(k) ?? 0) - (holding.get(k) ?? 0));
      worth -= traded * cost;
      let placed = 0;
      holding = new Map();
      for (const [k, weight] of targets) {
        const share = panel.shares[k] as Panel["shares"][number];
        const [open, close] = [share.open[t] as number, share.close[t] as number];
        const day = open > 0 && close > 0 ? close / open - 1 : 0;
        const value = weight * scale * worth;
        placed += value;
        holding.set(k, value * (1 + day));
      }
      cash = worth - placed;
      let total = 0;
      for (const [k, weight] of targets) {
        const share = panel.shares[k] as Panel["shares"][number];
        const [open, close] = [share.open[t] as number, share.close[t] as number];
        total += weight * (open > 0 && close > 0 ? close / open - 1 : 0);
      }
      rawChange = (1 + rawChange) * (1 + total) - 1;
    } else {
      for (const [k, value] of holding) {
        const fill = (panel.shares[k] as Panel["shares"][number]).fill;
        const change = (fill[t] as number) / (fill[t - 1] as number) - 1;
        rawChange += invested ? (value / invested) * change : 0;
        holding.set(k, value * (1 + change));
      }
    }
    // The change of what is held, as if all of the account were in it: the volatility target scales by this.
    raw.push(rawChange);
    let after = cash;
    for (const value of holding.values()) after += value;
    made[t - from] = after / before - 1;
    // Carried on as parts of 1.
    for (const [k, value] of holding) holding.set(k, value / after);
    cash /= after;
  }
  return made;
}

export type Stats = { yearly: number; deepest: number; sharpe: number; volatility: number };
export function statsOf(changes: ArrayLike<number>, start = 0, end = changes.length): Stats {
  let [level, high, deepest, sum, squares] = [1, 1, 0, 0, 0];
  const n = Math.max(1, end - start);
  for (let i = start; i < end; i++) {
    const change = changes[i] as number;
    level *= 1 + change;
    high = Math.max(high, level);
    deepest = Math.min(deepest, level / high - 1);
    sum += change;
    squares += change * change;
  }
  const mean = sum / n;
  const deviation = Math.sqrt(Math.max(0, squares / n - mean * mean));
  return {
    yearly: level ** (252 / n) - 1,
    deepest,
    sharpe: deviation ? (mean / deviation) * Math.sqrt(252) : 0,
    volatility: deviation * Math.sqrt(252),
  };
}

/**
 * The configurations traded unless the account's home holds its own (paper/portfolio.json, written by the lab):
 * the ten best of the five years to 2026-12-28, as the walk-forward test chooses them.
 */
export const CHOSEN: readonly Config[] = [
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 10,
    trend: true,
    regime: "trend",
    weight: "equal",
    target: 0.15,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 20,
    trend: true,
    regime: "trend",
    weight: "equal",
    target: 0.15,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 10,
    trend: true,
    regime: "trend",
    weight: "risk",
    target: 0.15,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 20,
    trend: true,
    regime: "trend",
    weight: "risk",
    target: 0.15,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 10,
    trend: true,
    regime: "trend",
    weight: "equal",
    target: null,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 20,
    trend: false,
    regime: "trend",
    weight: "equal",
    target: 0.15,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 20,
    trend: true,
    regime: "calm",
    weight: "equal",
    target: 0.15,
  },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 10,
    trend: true,
    regime: "calm",
    weight: "equal",
    target: 0.15,
  },
  { signal: "mom", look: 252, skip: 0, hold: 30, trend: true, regime: "trend", weight: "risk", target: 0.15 },
  {
    signal: "momlowvol",
    look: 252,
    skip: 21,
    hold: 10,
    trend: false,
    regime: "trend",
    weight: "equal",
    target: 0.15,
  },
];

/** By how much `config` scales `targets` down for its volatility target, from their last 60 sessions together. */
export function scaleNow(panel: Panel, config: Config, targets: ReadonlyMap<number, number>): number {
  const u = panel.calendar.length - 1;
  let total = 0;
  for (const weight of targets.values()) total += weight;
  if (!config.target || !total || u < 61) return 1;
  const changes: number[] = [];
  for (let t = u - 59; t <= u; t++) {
    let change = 0;
    for (const [k, weight] of targets) {
      const fill = (panel.shares[k] as Panel["shares"][number]).fill;
      change += (weight / total) * ((fill[t] as number) / (fill[t - 1] as number) - 1);
    }
    changes.push(change);
  }
  const mean = changes.reduce((sum, one) => sum + one, 0) / changes.length;
  const volatility = Math.sqrt(
    (changes.reduce((sum, one) => sum + (one - mean) ** 2, 0) / changes.length) * 252,
  );
  return volatility > config.target ? config.target / volatility : 1;
}

/** What `configs` in equal parts hold for the session after the panel's last: each share's part of the account. */
export function ensembleNow(panel: Panel, configs: readonly Config[]): Map<number, number> {
  const found = new Map<number, number>();
  for (const config of configs) {
    const targets = targetsAt(panel, config, panel.calendar.length);
    const scale = scaleNow(panel, config, targets);
    for (const [k, weight] of targets) found.set(k, (found.get(k) ?? 0) + (weight * scale) / configs.length);
  }
  return found;
}
