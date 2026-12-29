// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Choosing an option strategy by the state of the market, and replaying the past as if it were live: at each past
 * entry day the choice is made from what was known that day, the position is followed day by day at the contracts'
 * recorded closes, and it is closed at a target, at a stop, or at expiry. The thresholds are common practice and
 * were not chosen by trying which did best on the past.
 */
import { boundsOf, intrinsic, type Leg, normal } from "../compute/options.js";
import type { Contract } from "../contracts/option.js";
import { exerciseTax, optionCharges } from "../paper/charges.js";
import { ema } from "../swing/rules.js";
import { type PastDay, SLIPPAGE, STRATEGIES, type Strategy, stepFor, TICK } from "./strategies.js";

export type Regime = {
  trend: "up" | "down" | "flat";
  /** Option prices against how much the market has really been moving. */
  options: "cheap" | "fair" | "dear" | "unknown";
  /** Volatility a year, as fractions: of the last 20 sessions, and what the at-the-money straddle prices in. */
  realised: number;
  implied: number | null;
};

/** Below this ratio of implied to realised volatility options are cheap; above the other they are dear. */
export const CHEAP = 0.9;
export const DEAR = 1.25;
/** A position is closed at half of the most it can make, or when it has lost half of the most it can lose. */
export const EXITS = { target: 0.5, stop: 0.5 } as const;

/**
 * The market's state from `closes` (oldest first, the last is the day of the decision) and the price of the
 * at-the-money call and put together with `days` calendar days to expiry.
 */
export function regimeOf(closes: readonly number[], straddle: number | null, days: number): Regime {
  const spot = closes.at(-1) as number;
  const [fast, slow] = [ema(closes, 20).at(-1), ema(closes, 50).at(-1)];
  const trend =
    fast && slow && spot > fast && fast > slow
      ? "up"
      : fast && slow && spot < fast && fast < slow
        ? "down"
        : "flat";
  const moves = closes
    .slice(-21)
    .flatMap((close, i, all) => (i ? [Math.log(close / (all[i - 1] as number))] : []));
  const mean = moves.reduce((sum, one) => sum + one, 0) / Math.max(1, moves.length);
  const realised =
    Math.sqrt(moves.reduce((sum, one) => sum + (one - mean) ** 2, 0) / Math.max(1, moves.length - 1)) *
    Math.sqrt(252);
  // Brenner and Subrahmanyam (1988): an at-the-money straddle costs about 0.8 x spot x volatility x sqrt(time).
  const implied = straddle && days > 0 ? straddle / (0.8 * spot * Math.sqrt(days / 365)) : null;
  const ratio = implied && realised ? implied / realised : null;
  return {
    trend,
    options: ratio === null ? "unknown" : ratio < CHEAP ? "cheap" : ratio > DEAR ? "dear" : "fair",
    realised,
    implied,
  };
}

/** The strategy for `regime`, and why. */
export function choose(regime: Regime): { strategy: Strategy; why: string } {
  const { trend, options } = regime;
  const cheap = options === "cheap";
  const id = cheap
    ? trend === "up"
      ? "bull-call-spread"
      : trend === "down"
        ? "bear-put-spread"
        : "long-straddle"
    : trend === "up"
      ? "bull-put-spread"
      : trend === "down"
        ? "bear-call-spread"
        : options === "dear"
          ? "iron-condor"
          : "wide-condor";
  const percent = (value: number | null) => (value === null ? "unknown" : `${(value * 100).toFixed(1)}%`);
  const why =
    `the trend is ${trend} (price against its 20- and 50-day averages) and options are ${options} ` +
    `(they price in ${percent(regime.implied)} a year; the last 20 sessions moved at ${percent(regime.realised)}): ` +
    (cheap
      ? trend === "flat"
        ? "buy the move while it is cheap"
        : "buy the direction of the trend while options are cheap"
      : trend === "flat"
        ? "sell premium on both sides, with the loss limited"
        : "sell premium on the side the trend protects");
  return { strategy: STRATEGIES.find((one) => one.id === id) as Strategy, why };
}

export type ReplayTrade = {
  expiry: string;
  entered: string;
  spot: number;
  regime: Regime;
  strategy: string;
  strikes: string;
  /** Rupees for one lot. */
  mostLoss: number;
  /** After charges: closed by the rules, and had it been held to expiry. */
  gain: number;
  held: number;
  left: string;
  how: "target" | "stop" | "expiry";
  /** The position's gain at each close while it was open, before the cost of leaving. */
  days: { date: string; spot: number | null; gain: number }[];
};
export type Replay = {
  underlying: string;
  days: number;
  trades: ReplayTrade[];
  skipped: { expiry: string; why: string }[];
};

/**
 * The past replayed: `days` before each of `expiries` the strategy is chosen from that day's closes and option
 * prices, opened at that close, and followed to its target, its stop or expiry.
 */
export async function replay(
  underlying: string,
  expiries: readonly string[],
  days: number,
  closes: ReadonlyMap<string, number>,
  history: (contract: Contract, from: string) => Promise<PastDay[]>,
): Promise<Replay> {
  const sessions = [...closes.keys()].sort();
  const trades: ReplayTrade[] = [];
  const skipped: Replay["skipped"] = [];
  let free = "";
  for (const expiry of [...expiries].sort()) {
    const from = new Date(Date.parse(`${expiry}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const entered = sessions.find((date) => date >= from);
    if (!entered || entered >= expiry || entered < free) continue;
    const known = sessions.filter((date) => date <= entered).map((date) => closes.get(date) as number);
    const spot = known.at(-1) as number;
    const step = stepFor(underlying, spot);
    const strikeAt = (away: number) => Math.round((spot * (1 + away / 100)) / step) * step;
    const price = async (kind: "CE" | "PE") =>
      (await history({ underlying, expiry, kind, strike: strikeAt(0) }, entered)).find(
        (row) => row.date === entered,
      )?.close ?? null;
    const [call, put] = await Promise.all([price("CE"), price("PE")]);
    const left = (Date.parse(`${expiry}T00:00:00Z`) - Date.parse(`${entered}T00:00:00Z`)) / 86_400_000;
    const regime = regimeOf(known, call && put ? call + put : null, left);
    const { strategy } = choose(regime);
    const legs = strategy.legs.map((one) => ({
      ...one,
      contract: { underlying, expiry, kind: one.kind, strike: strikeAt(one.away) },
    }));
    const read = await Promise.all(legs.map((one) => history(one.contract, entered)));
    const first = read.map((rows) => rows.find((row) => row.date === entered));
    const last = read[0]?.find((row) => row.date === expiry);
    const final =
      last?.settle && last.underlying && Math.abs(last.settle / last.underlying - 1) < 0.1
        ? last.settle
        : last?.underlying;
    const lot = first[0]?.lot;
    if (first.some((row) => !row?.close) || !final || !lot) {
      skipped.push({
        expiry,
        why: !final ? "no settlement price" : "a leg has no price on the day of entry",
      });
      continue;
    }
    free = expiry;
    const quantities = legs.map((one) => (one.side === "buy" ? lot : -lot));
    /** What crossing the market costs at `closes`: the legs bought (or sold when leaving) at the worse side. */
    const crossed = (prices: readonly number[], leaving: boolean) =>
      prices.map((close, i) => {
        const lost = Math.max(TICK, close * SLIPPAGE);
        const buying = (legs[i]?.side === "buy") !== leaving;
        return buying ? close + lost : Math.max(TICK, close - lost);
      });
    const chargesOf = (prices: readonly number[], leaving: boolean) =>
      prices.reduce(
        (sum, one, i) =>
          sum + optionCharges((legs[i]?.side === "buy") !== leaving ? "BUY" : "SELL", one * lot),
        0,
      );
    const entry = crossed(
      first.map((row) => row?.close as number),
      false,
    );
    const cost = entry.reduce((sum, one, i) => sum + one * (quantities[i] as number), 0);
    const opening = chargesOf(entry, false);
    const position: Leg[] = legs.map((one, i) => ({
      kind: one.kind,
      strike: one.contract.strike,
      quantity: quantities[i] as number,
    }));
    const { least, most } = boundsOf(position);
    const mostLoss = cost - least;
    const target = EXITS.target * (Number.isFinite(most) ? most - cost : cost);
    // Held to the end: each leg is worth what it is in the money by.
    let worth = 0;
    let exercise = 0;
    for (const [i, one] of legs.entries()) {
      const value = intrinsic(one.kind, one.contract.strike, final) * (quantities[i] as number);
      worth += value;
      if (value > 0) exercise += exerciseTax(value);
    }
    const held = worth - cost - opening - exercise;
    let [gain, leftOn, how]: [number, string, ReplayTrade["how"]] = [held, expiry, "expiry"];
    const path: ReplayTrade["days"] = [];
    for (const date of sessions.filter((one) => one > entered && one < expiry)) {
      const marks = read.map((rows) => rows.find((row) => row.date === date)?.close ?? null);
      if (marks.some((one) => !one)) continue;
      const now =
        (marks as number[]).reduce((sum, one, i) => sum + one * (quantities[i] as number), 0) - cost;
      path.push({ date, spot: closes.get(date) ?? null, gain: now });
      if (now < target && now > -EXITS.stop * mostLoss) continue;
      const leaving = crossed(marks as number[], true);
      const value = leaving.reduce((sum, one, i) => sum + one * (quantities[i] as number), 0);
      gain = value - cost - opening - chargesOf(leaving, true);
      [leftOn, how] = [date, now >= target ? "target" : "stop"];
      break;
    }
    trades.push({
      expiry,
      entered,
      spot,
      regime,
      strategy: strategy.id,
      strikes: legs
        .map((one) => `${one.side === "buy" ? "+" : "-"}${one.contract.strike}${one.kind}`)
        .join(" "),
      mostLoss,
      gain,
      held,
      left: leftOn,
      how,
      days: path,
    });
  }
  return { underlying, days, trades, skipped };
}

/**
 * The probabilistic Sharpe ratio (Bailey and Lopez de Prado, 2012): the chance that the true Sharpe ratio of
 * `returns` is above zero, allowing for how few they are and for their skew and fat tails. Null under 3 returns.
 */
export function chanceOfSkill(returns: readonly number[]): { sharpe: number; chance: number } | null {
  const n = returns.length;
  if (n < 3) return null;
  const mean = returns.reduce((sum, one) => sum + one, 0) / n;
  const moment = (power: number) => returns.reduce((sum, one) => sum + (one - mean) ** power, 0) / n;
  const [deviation, spread] = [Math.sqrt(moment(2) * (n / (n - 1))), Math.sqrt(moment(2))];
  if (!deviation) return null;
  const sharpe = mean / deviation;
  const [skew, kurtosis] = [moment(3) / spread ** 3, moment(4) / spread ** 4];
  const doubt = Math.sqrt(Math.max(1e-12, 1 - skew * sharpe + ((kurtosis - 1) / 4) * sharpe ** 2));
  return { sharpe, chance: normal((sharpe * Math.sqrt(n - 1)) / doubt) };
}
