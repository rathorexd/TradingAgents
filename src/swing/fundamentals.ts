// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * A plain check of a company's soundness before a swing rule buys its share: it must make money, earn a fair return
 * on its owners' money, not be deep in debt, and not be shrinking fast. The figures are today's, from Yahoo: they
 * cannot be had as they stood in the past, so this check is NOT part of any backtest.
 */
export type Facts = { [field: string]: string | number | null | undefined };
export type Soundness = { sound: boolean; why: string };

export const SOUND = { margin: 0, roe: 0.1, debt: 2, shrink: -0.15 };
const FINANCIAL = /financ|bank|insur/i;

const numberOf = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;
const percent = (value: number) => `${(value * 100).toFixed(0)}%`;

/** Whether the company of `facts` (a profile) is sound enough to buy, and the figures that say so. */
export function soundness(facts: Facts): Soundness {
  const [margin, roe, growth, earnings] = [
    numberOf(facts.profit_margin),
    numberOf(facts.return_on_equity),
    numberOf(facts.revenue_growth),
    numberOf(facts.earnings_growth),
  ];
  // Debt as a multiple of equity; a lender's debt is its raw material and says nothing here.
  const raw = numberOf(facts.debt_to_equity);
  const debt = raw === null || FINANCIAL.test(String(facts.sector ?? "")) ? null : raw;
  const shown = [
    margin === null ? null : `profit margin ${percent(margin)}`,
    roe === null ? null : `return on equity ${percent(roe)}`,
    debt === null ? null : `debt ${debt.toFixed(1)} times equity`,
    growth === null ? null : `sales ${growth >= 0 ? "+" : ""}${percent(growth)}`,
  ].filter(Boolean);
  if (!shown.length) return { sound: true, why: "no figures to check" };
  const failed = [
    margin !== null && margin <= SOUND.margin ? "it is not making a profit" : null,
    roe !== null && roe < SOUND.roe ? `its return on equity is under ${percent(SOUND.roe)}` : null,
    debt !== null && debt > SOUND.debt ? `its debt is over ${SOUND.debt} times its equity` : null,
    growth !== null && earnings !== null && growth < SOUND.shrink && earnings < SOUND.shrink
      ? "its sales and profit are both falling fast"
      : null,
  ].filter(Boolean);
  return failed.length
    ? { sound: false, why: `${failed.join(", ")} (${shown.join(", ")})` }
    : { sound: true, why: shown.join(", ") };
}
