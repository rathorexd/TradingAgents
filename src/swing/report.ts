// SPDX-License-Identifier: Apache-2.0
/** Swing signals and backtests in words. */
import type { Result } from "./backtest.js";
import type { Scan, SystemRun } from "./desk.js";
import { RULES, SIZING, sharesFor } from "./rules.js";
import { type Luck, luckOf, type WalkYear } from "./walk.js";

const money = (value: number) =>
  `${value < 0 ? "-" : ""}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
const percent = (value: number, digits = 1) => `${value > 0 ? "+" : ""}${(value * 100).toFixed(digits)}%`;

export const rulesText = () =>
  [
    ...RULES.map((rule) => `${rule.id} (${rule.holds}): ${rule.idea}`),
    `All: signals at the close, orders at the next open; no purchases while the NIFTY 50 is below its 200-day average; ${SIZING.risk * 100}% of the account at risk to each stop, at most ${SIZING.position * 100}% in one share and ${SIZING.most} positions; the strongest over six months first.`,
  ].join("\n");

/** The signals, with what each would be in an account of `equity` rupees. */
export function scanText(scan: Scan, equity: number, position: number, most = 15): string {
  const { signals, date, marketUp, read, missing } = scan;
  const lines = [
    `Swing signals at the close of ${date}, from ${read} shares${missing.length ? ` (no prices of ${missing.join(", ")})` : ""}. Sized for ${money(equity)}.`,
    marketUp
      ? "The NIFTY 50 is above its 200-day average: the rules may buy."
      : "The NIFTY 50 is BELOW its 200-day average: the rules do not buy now. These are for information.",
  ];
  if (!signals.length) lines.push("No signals.");
  for (const one of signals.slice(0, most)) {
    const quantity = sharesFor(equity, one.close, one.stop, Math.min(SIZING.position, position));
    lines.push(
      `  ${one.symbol} (${one.rule}) close ₹${one.close.toFixed(2)}, stop ₹${one.stop.toFixed(2)} (${percent(one.stop / one.close - 1)}), ${quantity} shares = ${money(quantity * one.close)}, ${money(quantity * (one.close - one.stop))} at risk; ${one.why}; six months ${percent(one.strength, 0)}`,
    );
  }
  if (signals.length > most) lines.push(`  and ${signals.length - most} weaker ones`);
  lines.push(
    "A signal says a rule's conditions are met, not that the share will rise. Check news and result dates first.",
  );
  return lines.join("\n");
}

export function resultText(result: Result & { missing?: string[] }): string {
  const { own, index, held, trades } = result;
  const row = (name: string, curve: Result["own"]) =>
    `  ${name.padEnd(26)}${percent(curve.yearly).padStart(8)} a year  ${percent(curve.growth, 0).padStart(6)} in all  deepest fall ${percent(curve.deepest)}`;
  const reason = trades.filter((one) => one.why === "stop").length;
  const lines = [
    `Backtest of ${result.rule}, ${result.from} to ${result.to}, ${result.shares} shares, ${money(result.start)} to ${money(result.end)}`,
    row("The rule", own),
    row("NIFTY 50", index),
    row("Same shares, just held", held),
    `  ${trades.length} trades closed (${result.stillOpen} open): ${trades.length ? ((result.won / trades.length) * 100).toFixed(0) : 0}% won, average win ${money(result.averageWin ?? 0)}, average loss ${money(result.averageLoss ?? 0)}, profit factor ${result.profitFactor?.toFixed(2) ?? "-"}`,
    `  average trade ${result.expectancy?.toFixed(2) ?? "-"} times what its stop risked, held ${result.averageDays?.toFixed(0) ?? "-"} sessions; ${reason} ended at the stop`,
    `  ${(result.invested * 100).toFixed(0)}% of the money invested on average; charges ${money(result.charges)}`,
    "  By year (rule / NIFTY 50 / same shares held):",
    ...result.years.map(
      (one) =>
        `    ${one.year}  ${percent(one.own).padStart(7)} / ${percent(one.index).padStart(7)} / ${percent(one.held).padStart(7)}`,
    ),
  ];
  const luck = luckOf(result.daily);
  if (luck)
    lines.push(
      `  Sharpe ratio ${luck.sharpe.toFixed(2)}; ${(luck.real * 100).toFixed(0)}% chance that it is truly above zero (one rule alone; compare shows it against all tried)`,
    );
  const beats = own.yearly > held.yearly;
  lines.push(
    beats
      ? "It beat holding the same shares over this period."
      : `It did NOT beat simply holding the same shares${own.deepest > held.deepest ? ", though it fell less on the way" : ""}.`,
    "A list of an index holds today's members, which are there because they did well: that flatters all results on it, so compare",
    "the rule with the same shares held, not with the index; the list top200 is rebuilt each month from what was known then.",
    "Dividends, interest on idle cash and income tax are left out.",
  );
  return lines.join("\n");
}

/** All rules side by side, with how far each result can be trusted. */
export function compareText(found: readonly { result: Result; luck: Luck | null }[]): string {
  const any = found[0]?.result;
  if (!any) return "No rules were tested.";
  const chance = (value: number | null | undefined) =>
    value === null || value === undefined ? "-" : `${(value * 100).toFixed(0)}%`;
  return [
    `All rules, ${any.from} to ${any.to}, ${any.shares} shares. Held: ${percent(any.held.yearly)} a year, deepest fall ${percent(any.held.deepest)}. NIFTY 50: ${percent(any.index.yearly)} a year.`,
    `  ${"rule".padEnd(18)}${"a year".padStart(8)}${"fall".padStart(8)}${"trades".padStart(8)}${"won".padStart(6)}${"factor".padStart(8)}${"Sharpe".padStart(8)}${"real".padStart(7)}${"not luck".padStart(10)}`,
    ...[...found]
      .sort((a, b) => (b.luck?.sharpe ?? -9) - (a.luck?.sharpe ?? -9))
      .map(
        ({ result: one, luck }) =>
          `  ${one.rule.padEnd(18)}${percent(one.own.yearly).padStart(8)}${percent(one.own.deepest).padStart(8)}${String(one.trades.length).padStart(8)}${(one.trades.length ? `${((one.won / one.trades.length) * 100).toFixed(0)}%` : "-").padStart(6)}${(one.profitFactor?.toFixed(2) ?? "-").padStart(8)}${(luck?.sharpe.toFixed(2) ?? "-").padStart(8)}${chance(luck?.real).padStart(7)}${chance(luck?.deflated).padStart(10)}`,
      ),
    `"real": the chance the rule's true Sharpe ratio is above zero. "not luck": the same after allowing that the best of ${found.length} rules`,
    "tried looks good by chance (deflated Sharpe ratio); under about 90% a result should not be relied on.",
  ].join("\n");
}

/** A walk-forward test in words. */
export function walkText(years: readonly WalkYear[]): string {
  if (!years.length)
    return "There are too few years of prices: a walk needs three to choose on and one to judge.";
  const grown = (pick: (one: WalkYear) => number) => years.reduce((level, one) => level * (1 + pick(one)), 1);
  const yearly = (pick: (one: WalkYear) => number) => grown(pick) ** (1 / years.length) - 1;
  const cell = (value: number) => percent(value).padStart(9);
  const won = years.filter((one) => one.chosen.length && one.followed > one.every).length;
  const picked = years.filter((one) => one.chosen.length).length;
  return [
    "Walk-forward: each year's rules are those that passed on the three years before it (made money, profit factor 1.5 or more),",
    "traded in equal parts in that year; no rule passing means cash.",
    `  ${"year".padEnd(6)}${"followed".padStart(9)}${"all rules".padStart(10)}${"list held".padStart(10)}${"NIFTY 50".padStart(9)}  chosen`,
    ...years.map(
      (one) =>
        `  ${one.year.padEnd(6)}${cell(one.followed)}${cell(one.every).padStart(10)}${cell(one.held).padStart(10)}${cell(one.index)}  ${one.chosen.join(", ") || "none (cash)"}`,
    ),
    `  ${"a year".padEnd(6)}${cell(yearly((one) => one.followed))}${cell(yearly((one) => one.every)).padStart(10)}${cell(yearly((one) => one.held)).padStart(10)}${cell(yearly((one) => one.index))}`,
    `Choosing by the backtest beat following every rule alike in ${won} of the ${picked} years in which a rule passed.`,
    yearly((one) => one.followed) > yearly((one) => one.held)
      ? "Followed this way, the rules beat holding the list."
      : "Followed this way, the rules did NOT beat holding the list.",
    "Each year starts afresh with ₹10 lakh; what is open at a year's end is valued at its close.",
  ].join("\n");
}

/** Rules and whole-portfolio systems side by side. */
export function systemsText(run: SystemRun): string {
  const days = (Date.parse(run.to) - Date.parse(run.from)) / 86_400_000;
  const facts = (daily: readonly number[]) => {
    let [high, deepest] = [daily[0] ?? 1, 0];
    for (const value of daily) {
      high = Math.max(high, value);
      deepest = Math.min(deepest, value / high - 1);
    }
    return { yearly: ((daily.at(-1) ?? 1) / (daily[0] ?? 1)) ** (365.25 / Math.max(1, days)) - 1, deepest };
  };
  const ratios = run.rows.flatMap((one) => luckOf(one.daily)?.sharpe ?? []);
  const chance = (value: number | null | undefined) =>
    value === null || value === undefined ? "-" : `${(value * 100).toFixed(0)}%`;
  const line = (name: string, daily: readonly number[], among: readonly number[]) => {
    const [made, luck] = [facts(daily), luckOf(daily, among)];
    return `  ${name.padEnd(22)}${percent(made.yearly).padStart(8)}${percent(made.deepest).padStart(8)}${(luck?.sharpe.toFixed(2) ?? "-").padStart(8)}${chance(luck?.real).padStart(7)}${chance(luck?.deflated).padStart(10)}`;
  };
  const sorted = [...run.rows].sort(
    (a, b) => (luckOf(b.daily)?.sharpe ?? -9) - (luckOf(a.daily)?.sharpe ?? -9),
  );
  const given = run.bayes.weights.filter((one) => one.weight >= 0.005).sort((a, b) => b.weight - a.weight);
  return [
    `Rules and systems, ${run.from} to ${run.to}, ${run.shares} shares, after costs.`,
    `  ${"".padEnd(22)}${"a year".padStart(8)}${"fall".padStart(8)}${"Sharpe".padStart(8)}${"real".padStart(7)}${"not luck".padStart(10)}`,
    ...sorted.map((one) => line(one.kind === "system" ? `${one.id} (system)` : one.id, one.daily, ratios)),
    line("bayes (allocation)", run.bayes.daily, []),
    `  ${"the list, held".padEnd(22)}${percent(run.held?.yearly ?? 0).padStart(8)}${percent(run.held?.deepest ?? 0).padStart(8)}`,
    `  ${"NIFTY 50".padEnd(22)}${percent(run.index?.yearly ?? 0).padStart(8)}${percent(run.index?.deepest ?? 0).padStart(8)}`,
    `The Bayesian allocation now holds: ${given.map((one) => `${one.id} ${(one.weight * 100).toFixed(0)}%`).join(", ") || "cash"}.`,
    `"not luck" allows that the best of ${run.rows.length} tried looks good by chance; under about 90% a result should not be relied on.`,
    "rotation: the 20 strongest members monthly, in cash when the index is below its 200-day average or its volatility is over 25%.",
    "pairs: cointegrated pairs, long one and short the other through futures; it cannot be traded in the paper account.",
    "bayes: each month the money goes to the strategies whose results so far, shrunk toward zero, are positive.",
  ].join("\n");
}
