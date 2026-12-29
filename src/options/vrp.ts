// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The volatility risk premium on past expiries: what the at-the-money options priced in against what the market
 * then really did, a forecast of that made beforehand, and what selling the premium with limited loss (an iron
 * butterfly) earned: always, only when options were dear against the forecast, and with exits.
 */
import { intrinsic } from "../compute/options.js";
import type { Contract } from "../contracts/option.js";
import { exerciseTax, optionCharges } from "../paper/charges.js";
import { chanceOfSkill } from "./auto.js";
import { type PastDay, SLIPPAGE, stepFor, TICK } from "./strategies.js";

/** The wings are this far from the money, in percent; options are "dear" above this ratio of implied to forecast. */
export const VRP = { wings: 3, dear: 1.1, lambda: 0.94 };

/**
 * The volatility forecast for the days ahead, a year, from daily `closes` up to the day of the decision: an
 * exponentially weighted average of squared moves (RiskMetrics, 1996), the newest counting most.
 */
export function forecastVolatility(closes: readonly number[], lambda = VRP.lambda): number | null {
  if (closes.length < 61) return null;
  const moves = closes
    .slice(-251)
    .flatMap((close, i, all) => (i ? [Math.log(close / (all[i - 1] as number))] : []));
  let variance = moves.slice(0, 20).reduce((sum, one) => sum + one * one, 0) / 20;
  for (const move of moves.slice(20)) variance = lambda * variance + (1 - lambda) * move * move;
  return Math.sqrt(variance * 252);
}

/** The volatility a year that `closes` really showed. */
export function realisedVolatility(closes: readonly number[]): number | null {
  if (closes.length < 3) return null;
  const moves = closes.flatMap((close, i) => (i ? [Math.log(close / (closes[i - 1] as number))] : []));
  return Math.sqrt((moves.reduce((sum, one) => sum + one * one, 0) / moves.length) * 252);
}

export type VrpWeek = {
  expiry: string;
  entered: string;
  spot: number;
  /** Volatility a year: priced in, forecast on the day, of the 20 sessions before, and what then happened. */
  implied: number;
  forecast: number;
  before: number;
  after: number;
  /** One lot of the iron butterfly: rupees received, the most it can lose, and its gain after all costs. */
  credit: number;
  mostLoss: number;
  held: number;
  /** Closed at half the credit or at a loss of the whole credit, whichever came first; else held. */
  managed: number;
  how: "target" | "stop" | "expiry";
};
export type VrpStudy = {
  underlying: string;
  days: number;
  weeks: VrpWeek[];
  skipped: number;
};

/** Each of `expiries`, entered `days` before it at that day's close. */
export async function vrpStudy(
  underlying: string,
  expiries: readonly string[],
  days: number,
  closes: ReadonlyMap<string, number>,
  history: (contract: Contract, from: string) => Promise<PastDay[]>,
): Promise<VrpStudy> {
  const sessions = [...closes.keys()].sort();
  const weeks: VrpWeek[] = [];
  let skipped = 0;
  let free = "";
  for (const expiry of [...expiries].sort()) {
    const from = new Date(Date.parse(`${expiry}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const entered = sessions.find((date) => date >= from);
    if (!entered || entered >= expiry || entered < free) continue;
    const known = sessions.filter((date) => date <= entered).map((date) => closes.get(date) as number);
    const spot = known.at(-1) as number;
    const forecast = forecastVolatility(known);
    const before = realisedVolatility(known.slice(-21));
    const during = sessions
      .filter((date) => date >= entered && date <= expiry)
      .map((date) => closes.get(date) as number);
    const after = realisedVolatility(during);
    const step = stepFor(underlying, spot);
    const strike = (away: number) => Math.round((spot * (1 + away / 100)) / step) * step;
    // Bought first, as a broker requires: the wings, then the two sold at the money.
    const legs = [
      { side: -1, kind: "PE" as const, strike: strike(0) },
      { side: -1, kind: "CE" as const, strike: strike(0) },
      { side: 1, kind: "PE" as const, strike: strike(-VRP.wings) },
      { side: 1, kind: "CE" as const, strike: strike(VRP.wings) },
    ];
    const read: PastDay[][] = [];
    for (const one of legs)
      read.push(await history({ underlying, expiry, kind: one.kind, strike: one.strike }, entered));
    const first = read.map((rows) => rows.find((row) => row.date === entered));
    const last = read[0]?.find((row) => row.date === expiry);
    const final =
      last?.settle && last.underlying && Math.abs(last.settle / last.underlying - 1) < 0.1
        ? last.settle
        : last?.underlying;
    const lot = first[0]?.lot;
    const left = (Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${entered}T00:00:00Z`)) / 86_400_000;
    if (first.some((row) => !row?.close) || !final || !lot || !forecast || !before || !after) {
      skipped++;
      continue;
    }
    free = expiry;
    const quoted = first.map((row) => row?.close as number);
    // Brenner and Subrahmanyam (1988): an at-the-money straddle costs about 0.8 x spot x volatility x sqrt(time).
    const implied = ((quoted[0] as number) + (quoted[1] as number)) / (0.8 * spot * Math.sqrt(left / 365));
    /** The legs' prices after crossing the market, entering or leaving, and that trade's charges. */
    const crossed = (prices: readonly number[], leaving: boolean) =>
      prices.map((close, i) => {
        const lost = Math.max(TICK, close * SLIPPAGE);
        const buying = (legs[i]?.side as number) > 0 !== leaving;
        return buying ? close + lost : Math.max(TICK, close - lost);
      });
    const chargesOf = (prices: readonly number[], leaving: boolean) =>
      prices.reduce(
        (sum, one, i) =>
          sum + optionCharges((legs[i]?.side as number) > 0 !== leaving ? "BUY" : "SELL", one * lot),
        0,
      );
    const sumOf = (prices: readonly number[]) =>
      prices.reduce((sum, one, i) => sum + one * (legs[i]?.side as number) * lot, 0);
    const entry = crossed(quoted, false);
    const cost = sumOf(entry);
    const opening = chargesOf(entry, false);
    const credit = -cost;
    const width = Math.max(strike(0) - strike(-VRP.wings), strike(VRP.wings) - strike(0)) * lot;
    let [worth, exercise] = [0, 0];
    for (const one of legs) {
      const value = intrinsic(one.kind, one.strike, final) * one.side * lot;
      worth += value;
      if (value > 0) exercise += exerciseTax(value);
    }
    const held = worth - cost - opening - exercise;
    let [managed, how]: [number, VrpWeek["how"]] = [held, "expiry"];
    for (const date of sessions.filter((one) => one > entered && one < expiry)) {
      const marks = read.map((rows) => rows.find((row) => row.date === date)?.close ?? null);
      if (marks.some((one) => !one)) continue;
      const now = sumOf(marks as number[]) - cost;
      if (now < credit / 2 && now > -credit) continue;
      const leaving = crossed(marks as number[], true);
      managed = sumOf(leaving) - cost - opening - chargesOf(leaving, true);
      how = now >= credit / 2 ? "target" : "stop";
      break;
    }
    weeks.push({
      expiry,
      entered,
      spot,
      implied,
      forecast,
      before,
      after,
      credit,
      mostLoss: width - credit,
      held,
      managed,
      how,
    });
  }
  return { underlying, days, weeks, skipped };
}

export type VrpLine = {
  name: string;
  trades: number;
  total: number;
  won: number;
  worst: number;
  deepest: number;
  /** Per trade, on the money at risk; and the chance that the true ratio is above zero. */
  sharpe: number | null;
  chance: number | null;
};

/** The ways of trading the premium, each over the weeks it would have traded. */
export function vrpLines(weeks: readonly VrpWeek[]): VrpLine[] {
  const line = (name: string, of: readonly VrpWeek[], pick: (week: VrpWeek) => number): VrpLine => {
    const gains = of.map(pick);
    let [run, high, deepest] = [0, 0, 0];
    for (const gain of gains) {
      run += gain;
      high = Math.max(high, run);
      deepest = Math.min(deepest, run - high);
    }
    const skill = chanceOfSkill(of.map((week, i) => (gains[i] as number) / week.mostLoss));
    return {
      name,
      trades: of.length,
      total: run,
      won: gains.filter((one) => one > 0).length,
      worst: gains.length ? Math.min(...gains) : 0,
      deepest,
      sharpe: skill?.sharpe ?? null,
      chance: skill?.chance ?? null,
    };
  };
  const dear = weeks.filter((week) => week.implied / week.forecast >= VRP.dear);
  const rest = weeks.filter((week) => week.implied / week.forecast < VRP.dear);
  return [
    line("every expiry, held to the end", weeks, (week) => week.held),
    line("every expiry, with exits", weeks, (week) => week.managed),
    line(`only when dear (${VRP.dear}x forecast), held`, dear, (week) => week.held),
    line(`only when dear (${VRP.dear}x forecast), exits`, dear, (week) => week.managed),
    line("the expiries left out, held", rest, (week) => week.held),
  ];
}
