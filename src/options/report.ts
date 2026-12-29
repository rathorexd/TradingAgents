// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** Option plans and their tests in words. */
import { contractKey } from "../contracts/option.js";
import { chanceOfSkill, EXITS, type Regime, type Replay } from "./auto.js";
import type { Pick, Scanned } from "./desk.js";
import { type PastResult, type Plan, STRATEGIES } from "./strategies.js";
import { VRP, type VrpStudy, type VrpWeek, vrpLines } from "./vrp.js";

const money = (value: number) =>
  `${value < 0 ? "-" : ""}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

export const strategiesText = () =>
  [
    "Option strategies (each has a limit to its loss). Strikes are set by how far from the money they are:",
    ...STRATEGIES.map(
      (one) =>
        `  ${one.id.padEnd(17)} for ${one.view}. Legs: ${one.legs.map((leg) => `${leg.side} ${leg.kind === "CE" ? "call" : "put"} ${leg.away === 0 ? "at the money" : `${Math.abs(leg.away)}% ${leg.away > 0 ? "above" : "below"}`}`).join(", ")}`,
    ),
  ].join("\n");

export function planText(plan: Plan): string {
  const { strategy, legs, cost, lot, lots } = plan;
  const worst = plan.mostLoss + plan.charges;
  return [
    `${strategy.name} on ${plan.underlying}, expiring ${plan.expiry} (${plan.daysLeft.toFixed(1)} days left); spot ${plan.spot} as of ${plan.at}; ${lots} lot of ${lot}`,
    `For ${strategy.view}.`,
    ...legs.map((one) => `  ${one.side.padEnd(4)} ${contractKey(one.contract).slice(4)} at ₹${one.price}`),
    cost >= 0
      ? `You pay ${money(cost)} now.`
      : `You receive ${money(-cost)} now, and ${money(plan.mostLoss - cost)} of cash is set aside until it ends.`,
    `Most it can lose: ${money(worst)} (with charges of about ${money(plan.charges)}). Most it can make: ${plan.mostGain === null ? "no limit" : money(plan.mostGain - plan.charges)}.`,
    `Breakeven at expiry: ${plan.breakevens.map((one) => one.toFixed(0)).join(" and ") || "none"}. Chance of any gain: about ${plan.chance === null ? "?" : (plan.chance * 100).toFixed(0)}% by the prices' own volatility.`,
    ...(plan.problem ? [`It cannot be traded as planned now: ${plan.problem}.`] : []),
  ].join("\n");
}

export function pastText(result: PastResult): string {
  const { trades, skipped } = result;
  if (!trades.length)
    return `No past expiry of ${result.underlying} could be tested (${skipped.length} had prices missing).`;
  const wins = trades.filter((one) => one.gain > 0);
  const losses = trades.filter((one) => one.gain <= 0);
  const sum = (of: readonly { gain: number }[]) => of.reduce((total, one) => total + one.gain, 0);
  const total = sum(trades);
  const risked = trades.reduce((all, one) => all + one.mostLoss, 0) / trades.length;
  // The running total's deepest fall from a high.
  let [high, run, deepest] = [0, 0, 0];
  for (const one of trades) {
    run += one.gain;
    high = Math.max(high, run);
    deepest = Math.min(deepest, run - high);
  }
  const worst = trades.reduce((a, b) => (b.gain < a.gain ? b : a));
  const lines = [
    `Test of ${result.strategy} on ${result.underlying}: opened ${result.days} days before each expiry at the close, held to expiry, one lot, ${trades[0]?.entered} to ${trades.at(-1)?.expiry}`,
    `  ${trades.length} trades: ${wins.length} gained (average ${money(wins.length ? sum(wins) / wins.length : 0)}), ${losses.length} lost (average ${money(losses.length ? sum(losses) / losses.length : 0)})`,
    `  In all ${money(total)} after charges, ${money(total / trades.length)} a trade; on average ${money(risked)} was at risk in each, so ${((total / trades.length / risked) * 100).toFixed(1)}% of the risk a trade`,
    `  Worst trade ${money(worst.gain)} (expiry ${worst.expiry}); deepest fall of the running total ${money(deepest)}`,
    "  The last ones:",
    ...trades
      .slice(-6)
      .map(
        (one) =>
          `    ${one.entered} to ${one.expiry}: ${one.strikes}, spot ${one.spot.toFixed(0)} to ${one.settled.toFixed(0)}: ${money(one.gain)}`,
      ),
  ];
  if (skipped.length) lines.push(`  ${skipped.length} expiries left out for missing prices.`);
  lines.push(
    total > 0 ? "It made money over this period." : "It LOST money over this period.",
    "Closing prices are not prices one could have traded at exactly, and no position was closed early. A year holds about",
    `${Math.round(trades.length)} trades here: too few to tell luck from an edge. Treat this as a rough check, not as proof.`,
  );
  return lines.join("\n");
}

/** Every strategy's test side by side, best first: one lot each time, after charges. */
export function compareText(results: readonly PastResult[]): string {
  const rows = results
    .filter((one) => one.trades.length)
    .map((one) => {
      const gains = one.trades.map((trade) => trade.gain);
      const total = gains.reduce((sum, gain) => sum + gain, 0);
      let [level, peak, fall] = [0, 0, 0];
      for (const gain of gains) {
        level += gain;
        peak = Math.max(peak, level);
        fall = Math.min(fall, level - peak);
      }
      return {
        id: one.strategy,
        trades: gains.length,
        won: gains.filter((gain) => gain > 0).length,
        total,
        worst: Math.min(...gains),
        fall,
        risked: one.trades.reduce((sum, trade) => sum + trade.mostLoss, 0) / gains.length,
      };
    })
    .sort((a, b) => b.total - a.total);
  const first = results[0];
  if (!first || !rows.length) return "None of the strategies could be tested: the past prices did not come.";
  const cell = (text: string, width: number) => text.padStart(width);
  return [
    `Every strategy on ${first.underlying}, opened ${first.days} days before each expiry and held to it; one lot each time, after charges.`,
    `  ${"strategy".padEnd(17)}${cell("trades", 7)}${cell("won", 5)}${cell("total", 12)}${cell("worst trade", 13)}${cell("deepest fall", 14)}${cell("at risk each", 14)}`,
    ...rows.map(
      (one) =>
        `  ${one.id.padEnd(17)}${cell(String(one.trades), 7)}${cell(String(one.won), 5)}${cell(money(one.total), 12)}${cell(money(one.worst), 13)}${cell(money(one.fall), 14)}${cell(money(one.risked), 14)}`,
    ),
    ...results
      .filter((one) => !one.trades.length)
      .map((one) => `  ${one.strategy}: no expiry could be tested`),
    "A year holds few trades: too few to tell luck from an edge. The same months decide all of these, so a strategy that",
    "gained here mostly tells you what kind of market it was. Each one alone: options test <underlying> <strategy>.",
  ].join("\n");
}

/** The strategy chosen for the market as it is, with its plan. */
export function pickText(pick: { regime: Regime; why: string; plan: Plan }): string {
  return [
    `Chosen for ${pick.plan.underlying} now: ${pick.plan.strategy.name}, because ${pick.why}.`,
    `Close it at half of the most it can make, or when it has lost half of the most it can lose; otherwise it runs to expiry.`,
    "",
    planText(pick.plan),
  ].join("\n");
}

/** A replay of the past in words: what was chosen when, how it ended, and how far the result can be trusted. */
export function replayText(result: Replay): string {
  const { trades, skipped } = result;
  if (!trades.length)
    return `No past expiry of ${result.underlying} could be replayed (${skipped.length} had prices missing).`;
  const sum = (of: readonly number[]) => of.reduce((total, one) => total + one, 0);
  const fallOf = (gains: readonly number[]) => {
    let [high, run, deepest] = [0, 0, 0];
    for (const gain of gains) {
      run += gain;
      high = Math.max(high, run);
      deepest = Math.min(deepest, run - high);
    }
    return deepest;
  };
  const managed = trades.map((one) => one.gain);
  const held = trades.map((one) => one.held);
  const line = (name: string, gains: readonly number[]) =>
    `  ${name.padEnd(28)}${money(sum(gains)).padStart(12)}   ${String(gains.filter((one) => one > 0).length).padStart(2)} of ${gains.length} gained   worst ${money(Math.min(...gains))}   deepest fall ${money(fallOf(gains))}`;
  const byStrategy = new Map<string, number[]>();
  for (const one of trades) byStrategy.set(one.strategy, [...(byStrategy.get(one.strategy) ?? []), one.gain]);
  const skill = chanceOfSkill(trades.map((one) => one.gain / one.mostLoss));
  const span =
    (Date.parse(trades.at(-1)?.expiry as string) - Date.parse(trades[0]?.entered as string)) /
    (365 * 86_400_000);
  const lines = [
    `Replay of ${result.underlying} as if live, ${trades[0]?.entered} to ${trades.at(-1)?.expiry}: ${result.days} days before each expiry the strategy was chosen`,
    "from that day's trend and option prices, opened at the close with one lot, and followed day by day.",
    line(`Closed by the rules (${EXITS.target * 100}%/${EXITS.stop * 100}%)`, managed),
    line("Same choices held to expiry", held),
    `  Ended at the target ${trades.filter((one) => one.how === "target").length}, at the stop ${trades.filter((one) => one.how === "stop").length}, at expiry ${trades.filter((one) => one.how === "expiry").length}.`,
    "  What was chosen:",
    ...[...byStrategy]
      .sort((a, b) => sum(b[1]) - sum(a[1]))
      .map(
        ([id, gains]) =>
          `    ${id.padEnd(17)}${String(gains.length).padStart(3)} times  ${money(sum(gains)).padStart(11)}  ${gains.filter((one) => one > 0).length} gained`,
      ),
  ];
  if (skill && span > 0)
    lines.push(
      `  Sharpe ratio ${(skill.sharpe * Math.sqrt(trades.length / span)).toFixed(2)} a year on the money at risk; chance that there is skill and not luck in it: ${(skill.chance * 100).toFixed(0)}%`,
      "  (probabilistic Sharpe ratio, Bailey and Lopez de Prado 2012; 95% is the usual bar).",
    );
  lines.push("  The last ones, day by day:");
  for (const one of trades.slice(-3)) {
    lines.push(
      `    ${one.entered}: spot ${one.spot.toFixed(0)}, trend ${one.regime.trend}, options ${one.regime.options} -> ${one.strategy} ${one.strikes} (most to lose ${money(one.mostLoss)})`,
      ...one.days.map(
        (day) => `      ${day.date}  spot ${day.spot?.toFixed(0) ?? "-"}  position ${money(day.gain)}`,
      ),
      `      ${one.left}  closed at ${one.how === "expiry" ? "expiry" : `the ${one.how}`}: ${money(one.gain)} after charges (held to expiry: ${money(one.held)})`,
    );
  }
  if (skipped.length) lines.push(`  ${skipped.length} expiries left out for missing prices.`);
  lines.push(
    "This is a replay on daily closing prices: within a day a stop can be passed through, and a close is not a price one",
    "could trade at exactly (1% of each premium is taken for that). Too few trades to tell luck from an edge with certainty.",
  );
  return lines.join("\n");
}

/** A scan of several underlyings: what the chooser picks for each now, the dearest options first. */
export function scanText(found: readonly Scanned[]): string {
  const ratio = (one: Scanned) =>
    one.pick?.regime.implied && one.pick.regime.realised
      ? one.pick.regime.implied / one.pick.regime.realised
      : 0;
  const percent = (value: number | null | undefined) => (value ? `${(value * 100).toFixed(0)}%` : "-");
  const read = found.filter((one) => one.pick).sort((a, b) => ratio(b) - ratio(a));
  const cell = (text: string, width: number) => text.padStart(width);
  const lines = [
    "What the chooser picks for each now (one lot), those whose options are dearest against their real moves first:",
    `  ${"underlying".padEnd(11)}${"trend".padEnd(6)}${cell("implied", 8)}${cell("real", 6)}  ${"strategy".padEnd(17)}${"expiry".padEnd(11)}${cell("now", 10)}${cell("most gain", 11)}${cell("most loss", 11)}${cell("chance", 8)}`,
    ...read.map((one) => {
      const { regime, plan } = one.pick as Pick;
      return (
        `  ${one.underlying.padEnd(11)}${regime.trend.padEnd(6)}${cell(percent(regime.implied), 8)}${cell(percent(regime.realised), 6)}  ${plan.strategy.id.padEnd(17)}${plan.expiry.padEnd(11)}${cell(money(-plan.cost), 10)}${cell(plan.mostGain === null ? "no limit" : money(plan.mostGain), 11)}${cell(money(-(plan.mostLoss + plan.charges)), 11)}${cell(percent(plan.chance), 8)}` +
        (plan.problem ? `  cannot be traded now: ${plan.problem}` : "")
      );
    }),
    ...found
      .filter((one) => !one.pick)
      .map((one) => `  ${one.underlying.padEnd(11)}could not be read: ${one.failed}`),
    '"now" is what you receive (or, when negative, pay) for one lot. A share\'s lot is large: see that the most loss fits the',
    "account's option limit. Options priced above the real moves favour selling premium, below them buying it; neither is",
    "a promise. The plan of one: options auto <underlying>; to place it on paper: options auto <underlying> trade",
  ];
  return lines.join("\n");
}

/** The volatility risk premium study in words. */
export function vrpText(study: VrpStudy): string {
  const { weeks } = study;
  if (weeks.length < 3)
    return `Too few past expiries of ${study.underlying} had prices (${study.skipped} left out).`;
  const mean = (of: readonly number[]) => of.reduce((sum, one) => sum + one, 0) / Math.max(1, of.length);
  const points = (value: number) => `${(value * 100).toFixed(1)}%`;
  const error = (pick: (week: VrpWeek) => number) =>
    Math.sqrt(mean(weeks.map((week) => (pick(week) - week.after) ** 2)));
  const premium = weeks.map((week) => week.implied - week.after);
  const lines = vrpLines(weeks);
  const cell = (text: string, width: number) => text.padStart(width);
  const years = [...new Set(weeks.map((week) => week.expiry.slice(0, 4)))];
  return [
    `Volatility risk premium on ${study.underlying}: ${weeks.length} expiries, ${weeks[0]?.entered} to ${weeks.at(-1)?.expiry}, entered ${study.days} days before each (${study.skipped} left out for missing prices).`,
    `  Options priced in ${points(mean(weeks.map((week) => week.implied)))} a year on average; the market then moved at ${points(mean(weeks.map((week) => week.after)))}.`,
    `  The premium (implied less what happened) averaged ${points(mean(premium))} and was positive before ${weeks.filter((_, i) => (premium[i] as number) > 0).length} of ${weeks.length} expiries.`,
    `  Forecasting what would happen, the usual miss: the weighted forecast ${points(error((week) => week.forecast))}, the last 20 sessions ${points(error((week) => week.before))}, the options themselves ${points(error((week) => week.implied))}.`,
    "",
    `Selling it with the loss limited: an iron butterfly of one lot (sell the call and put at the money, buy both ${VRP.wings}% away), after charges and slippage.`,
    `  ${"".padEnd(38)}${cell("trades", 7)}${cell("total", 12)}${cell("won", 6)}${cell("worst", 11)}${cell("deepest", 11)}${cell("Sharpe", 8)}${cell("real", 6)}`,
    ...lines.map(
      (one) =>
        `  ${one.name.padEnd(38)}${cell(String(one.trades), 7)}${cell(money(one.total), 12)}${cell(one.trades ? `${((one.won / one.trades) * 100).toFixed(0)}%` : "-", 6)}${cell(money(one.worst), 11)}${cell(money(one.deepest), 11)}${cell(one.sharpe === null ? "-" : one.sharpe.toFixed(2), 8)}${cell(one.chance === null ? "-" : `${(one.chance * 100).toFixed(0)}%`, 6)}`,
    ),
    `  Exits: closed at half the premium received, or at a loss equal to it. "Sharpe" is for one trade, on the money at risk; "real" the chance it is truly above zero.`,
    "  By year (every expiry held / with exits / only when dear, exits):",
    ...years.map((year) => {
      const of = weeks.filter((week) => week.expiry.startsWith(year));
      const dear = of.filter((week) => week.implied / week.forecast >= VRP.dear);
      const sum = (list: readonly VrpWeek[], pick: (week: VrpWeek) => number) =>
        money(list.reduce((total, week) => total + pick(week), 0));
      return `    ${year}  ${cell(
        sum(of, (week) => week.held),
        11,
      )} / ${cell(
        sum(of, (week) => week.managed),
        11,
      )} / ${cell(
        sum(dear, (week) => week.managed),
        11,
      )}  (${of.length} expiries, ${dear.length} dear)`;
    }),
    "Prices are each contract's recorded close: a real fill is worse in a fast market, and a gap can pass a stop.",
  ].join("\n");
}
