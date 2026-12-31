// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The swing lab: short-horizon share strategies (days to weeks) on the 200 most traded shares as they stood each
 * month, seventeen years of daily prices: buying dips, breakouts, trends and a weekly rotation. Each decides on a
 * day's close and trades at the next open, after costs; then chosen walk-forward. bun scripts/lab-swing.ts
 * (scripts/lab-data.ts writes the prices it reads).
 */
import { promises as fs } from "node:fs";
import { luckOf } from "../src/swing/walk.js";

const dir = process.env.HOME + "/.cache/ta-lab";
const read = JSON.parse(await fs.readFile(dir + "/data.json", "utf8")) as {
  calendar: string[];
  index: number[];
  months: Record<string, number[]>;
  shares: { symbol: string; t: number[]; open: number[]; close: number[] }[];
};
const size = read.calendar.length;
const COST = 0.0022;
const N = read.shares.length;
const open: Float64Array[] = [];
const close: Float64Array[] = [];
const fill: Float64Array[] = [];
for (const one of read.shares) {
  const [o, c, f] = [
    new Float64Array(size).fill(Number.NaN),
    new Float64Array(size).fill(Number.NaN),
    new Float64Array(size).fill(Number.NaN),
  ];
  one.t.forEach((t, i) => {
    if (t < 0) return;
    o[t] = one.open[i] as number;
    c[t] = one.close[i] as number;
  });
  let last = Number.NaN;
  for (let t = 0; t < size; t++) {
    if (!Number.isNaN(c[t] as number)) last = c[t] as number;
    f[t] = last;
  }
  open.push(o);
  close.push(c);
  fill.push(f);
}
// Members of a session: last month's list, so that nothing of this month chose them.
const monthList = Object.keys(read.months).sort();
const memberAt: Uint8Array[] = Array.from({ length: size }, () => new Uint8Array(N));
read.calendar.forEach((date, t) => {
  const at = monthList.indexOf(date.slice(0, 7));
  for (const k of read.months[monthList[at - 1] ?? ""] ?? []) (memberAt[t] as Uint8Array)[k] = 1;
});
const average = (series: Float64Array, n: number) => {
  const out = new Float64Array(size).fill(Number.NaN);
  let sum = 0;
  for (let t = 0; t < size; t++) {
    sum += series[t] as number;
    if (t >= n) sum -= series[t - n] as number;
    if (t >= n - 1) out[t] = sum / n;
  }
  return out;
};
const highest = (series: Float64Array, n: number) => {
  const out = new Float64Array(size).fill(Number.NaN);
  for (let t = n; t < size; t++) {
    let high = Number.NEGATIVE_INFINITY;
    // The highest close of the n sessions BEFORE t.
    for (let u = t - n; u < t; u++) if ((series[u] as number) > high) high = series[u] as number;
    out[t] = high;
  }
  return out;
};
const rsi2 = (series: Float64Array) => {
  const out = new Float64Array(size).fill(Number.NaN);
  let [gain, loss] = [0, 0];
  for (let t = 1; t < size; t++) {
    const move = (series[t] as number) - (series[t - 1] as number);
    if (Number.isNaN(move)) continue;
    gain = (gain + Math.max(0, move)) / 2;
    loss = (loss + Math.max(0, -move)) / 2;
    out[t] = gain + loss ? (100 * gain) / (gain + loss) : 50;
  }
  return out;
};
console.log("preparing " + N + " shares over " + size + " sessions...");
const sma: Record<number, Float64Array[]> = {};
for (const n of [5, 10, 20, 50, 100, 200]) sma[n] = fill.map((one) => average(one, n));
const top: Record<number, Float64Array[]> = {};
for (const n of [20, 55, 126, 252]) top[n] = fill.map((one) => highest(one, n));
const rsi = fill.map(rsi2);
const index = Float64Array.from(read.index);
const index200 = average(index, 200);
const rose = (k: number, t: number, n: number) =>
  ((fill[k] as Float64Array)[t] as number) / ((fill[k] as Float64Array)[t - n] as number) - 1;
const S = (n: number, k: number, t: number) => ((sma[n] as Float64Array[])[k] as Float64Array)[t] as number;

/**
 * A portfolio of equal slots. After the close of session u it is asked which holdings to sell and which
 * shares to buy, best first; both trade at the open of u+1.
 */
type Held = { k: number; quantity: number; since: number; paid: number; peak: number };
type Rule = {
  family: string;
  name: string;
  slots: number;
  regime: boolean;
  wants: (u: number) => { k: number; score: number }[];
  leaves: (held: Held, u: number) => boolean;
};
function run(rule: Rule, from: number): Float64Array {
  const changes = new Float64Array(size - from);
  let cash = 1;
  let holding: Held[] = [];
  let worth = 1;
  for (let t = from; t < size; t++) {
    const u = t - 1;
    // Sales first, at this open; a share with no price today is carried.
    const kept: Held[] = [];
    for (const held of holding) {
      const price = (open[held.k] as Float64Array)[t] as number;
      const gone =
        Number.isNaN((close[held.k] as Float64Array)[t] as number) &&
        t - held.since > 5 &&
        Number.isNaN((close[held.k] as Float64Array)[u] as number);
      if (price > 0 && rule.leaves(held, u)) cash += held.quantity * price * (1 - COST);
      else if (gone && t - held.since > 30 && !(((fill[held.k] as Float64Array)[t] as number) > 0)) cash += 0;
      else kept.push(held);
    }
    holding = kept;
    const free = rule.slots - holding.length;
    if (free > 0 && (!rule.regime || (index[u] as number) > (index200[u] as number))) {
      const have = new Set(holding.map((one) => one.k));
      const wanted = rule
        .wants(u)
        .filter((one) => !have.has(one.k) && ((open[one.k] as Float64Array)[t] as number) > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, free);
      for (const one of wanted) {
        const money = Math.min(cash, worth / rule.slots);
        if (money < worth / rule.slots / 2) break;
        const price = (open[one.k] as Float64Array)[t] as number;
        cash -= money;
        holding.push({
          k: one.k,
          quantity: (money * (1 - COST)) / price,
          since: t,
          paid: price,
          peak: price,
        });
      }
    }
    let now = cash;
    for (const held of holding) {
      const price = (fill[held.k] as Float64Array)[t] as number;
      if (price > held.peak) held.peak = price;
      now += held.quantity * price;
    }
    changes[t - from] = now / worth - 1;
    worth = now;
  }
  return changes;
}
const members = (u: number, pick: (k: number) => number | undefined) => {
  const out: { k: number; score: number }[] = [];
  const list = memberAt[u] as Uint8Array;
  for (let k = 0; k < N; k++) {
    if (!list[k] || Number.isNaN((close[k] as Float64Array)[u] as number)) continue;
    const score = pick(k);
    if (score !== undefined && Number.isFinite(score)) out.push({ k, score });
  }
  return out;
};

const rules: Rule[] = [];
// 1. Buying the sharpest falls of the last days, for a bounce (short-term reversal).
for (const look of [2, 3, 5])
  for (const trend of [false, true])
    for (const hold of [2, 3, 5, 10])
      for (const slots of [10, 20])
        for (const regime of [false, true])
          for (const least of [0.04, 0.08])
            rules.push({
              family: "dip",
              name:
                "dip: fell " +
                least * 100 +
                "%+ in " +
                look +
                " sessions" +
                (trend ? ", above its 200-day average" : "") +
                ", held " +
                hold +
                ", " +
                slots +
                " slots" +
                (regime ? ", index above 200-day" : ""),
              slots,
              regime,
              wants: (u) =>
                members(u, (k) => {
                  const fell = -rose(k, u, look);
                  if (fell < least || (trend && !(((fill[k] as Float64Array)[u] as number) > S(200, k, u))))
                    return undefined;
                  return fell;
                }),
              leaves: (held, u) => u + 1 - held.since >= hold,
            });
// 2. A two-day RSI low in a rising share, sold on the first strength (Connors).
for (const under of [5, 10, 20])
  for (const exit of ["above5", "held5", "held10"] as const)
    for (const slots of [10, 20])
      for (const regime of [false, true])
        rules.push({
          family: "rsi2",
          name:
            "rsi2 under " +
            under +
            " above the 200-day average, out " +
            exit +
            ", " +
            slots +
            " slots" +
            (regime ? ", index above 200-day" : ""),
          slots,
          regime,
          wants: (u) =>
            members(u, (k) => {
              const value = (rsi[k] as Float64Array)[u] as number;
              if (!(value < under) || !(((fill[k] as Float64Array)[u] as number) > S(200, k, u)))
                return undefined;
              return -value;
            }),
          leaves: (held, u) =>
            exit === "above5"
              ? ((fill[held.k] as Float64Array)[u] as number) > S(5, held.k, u) || u + 1 - held.since >= 10
              : u + 1 - held.since >= (exit === "held5" ? 5 : 10),
        });
// 3. A close above the highest close of the last n sessions, held while the trend lasts.
for (const look of [20, 55, 126, 252])
  for (const exit of ["sma20", "sma50", "trail10", "trail15", "held20"] as const)
    for (const slots of [10, 20])
      for (const regime of [false, true])
        rules.push({
          family: "breakout",
          name:
            "breakout: new " +
            look +
            "-session high, out " +
            exit +
            ", " +
            slots +
            " slots" +
            (regime ? ", index above 200-day" : ""),
          slots,
          regime,
          wants: (u) =>
            members(u, (k) => {
              const price = (fill[k] as Float64Array)[u] as number;
              const before = ((top[look] as Float64Array[])[k] as Float64Array)[u] as number;
              // New today: yesterday's close was not above the high before it.
              const was = (fill[k] as Float64Array)[u - 1] as number;
              if (
                !(price > before) ||
                was > (((top[look] as Float64Array[])[k] as Float64Array)[u - 1] as number)
              )
                return undefined;
              return rose(k, u, 126);
            }),
          leaves: (held, u) => {
            const price = (fill[held.k] as Float64Array)[u] as number;
            if (exit === "sma20") return price < S(20, held.k, u);
            if (exit === "sma50") return price < S(50, held.k, u);
            if (exit === "held20") return u + 1 - held.since >= 20;
            return price < held.peak * (exit === "trail10" ? 0.9 : 0.85);
          },
        });
// 4. Trend: bought when the short average crosses above the long one, sold when the price falls under the short.
for (const [fast, slow] of [
  [20, 100],
  [50, 200],
  [10, 50],
] as const)
  for (const exit of ["price", "cross"] as const)
    for (const slots of [10, 20])
      for (const regime of [false, true])
        rules.push({
          family: "trend",
          name:
            "trend: " +
            fast +
            "-day average crosses above " +
            slow +
            "-day, out on " +
            exit +
            ", " +
            slots +
            " slots" +
            (regime ? ", index above 200-day" : ""),
          slots,
          regime,
          wants: (u) =>
            members(u, (k) => {
              if (!(S(fast, k, u) > S(slow, k, u)) || S(fast, k, u - 1) > S(slow, k, u - 1)) return undefined;
              return rose(k, u, 63);
            }),
          leaves: (held, u) =>
            exit === "price"
              ? ((fill[held.k] as Float64Array)[u] as number) < S(fast, held.k, u)
              : S(fast, held.k, u) < S(slow, held.k, u),
        });
// 5. A rotation every week or two into the shares that rose most.
for (const look of [21, 63, 126, 252])
  for (const skip of [0, 5])
    for (const slots of [10, 20])
      for (const every of [5, 10])
        for (const regime of [false, true])
          rules.push({
            family: "rotation",
            name:
              "rotation: top " +
              slots +
              " by " +
              look +
              "-session rise" +
              (skip ? " leaving out the last " + skip : "") +
              ", every " +
              every +
              " sessions" +
              (regime ? ", index above 200-day" : ""),
            slots,
            regime,
            wants: (u) =>
              u % every
                ? []
                : members(
                    u,
                    (k) =>
                      ((fill[k] as Float64Array)[u - skip] as number) /
                        ((fill[k] as Float64Array)[u - look] as number) -
                      1,
                  ),
            leaves: (held, u) => {
              if (u % every) return false;
              if (regime && !((index[u] as number) > (index200[u] as number))) return true;
              // Kept while still among the best one and a half times the slots.
              const ranked = members(
                u,
                (k) =>
                  ((fill[k] as Float64Array)[u - skip] as number) /
                    ((fill[k] as Float64Array)[u - look] as number) -
                  1,
              ).sort((a, b) => b.score - a.score);
              return !ranked.slice(0, Math.round(slots * 1.5)).some((one) => one.k === held.k);
            },
          });
// 6. Pullback in a strong share: among the best by half-year rise, the ones that dipped under their 10-day average.
for (const dip of [5, 10, 20])
  for (const exit of ["high20", "held10", "trail10"] as const)
    for (const slots of [10, 20])
      for (const regime of [false, true])
        rules.push({
          family: "pullback",
          name:
            "pullback: up 20%+ in 126 sessions, closed under its " +
            dip +
            "-day average then back above, out " +
            exit +
            ", " +
            slots +
            " slots" +
            (regime ? ", index above 200-day" : ""),
          slots,
          regime,
          wants: (u) =>
            members(u, (k) => {
              const strong = rose(k, u, 126);
              if (!(strong > 0.2)) return undefined;
              const [now, before] = [
                (fill[k] as Float64Array)[u] as number,
                (fill[k] as Float64Array)[u - 1] as number,
              ];
              if (!(now > S(dip, k, u)) || !(before < S(dip, k, u - 1))) return undefined;
              return strong;
            }),
          leaves: (held, u) => {
            const price = (fill[held.k] as Float64Array)[u] as number;
            if (exit === "held10") return u + 1 - held.since >= 10;
            if (exit === "trail10") return price < held.peak * 0.9;
            return (
              price >= (((top[20] as Float64Array[])[held.k] as Float64Array)[u] as number) ||
              price < held.paid * 0.93 ||
              u + 1 - held.since >= 30
            );
          },
        });

const firstMonth = monthList.find((month) => (read.months[month] ?? []).length >= 150) ?? "";
const from = Math.max(262, read.calendar.findIndex((date) => date.slice(0, 7) > firstMonth) + 262);
const days = size - from;
console.log(rules.length + " rules, " + read.calendar[from] + " to " + read.calendar[size - 1]);
const began = Date.now();
const runs = rules.map((rule, i) => {
  if (i % 50 === 0) console.log("  " + i + " done, " + Math.round((Date.now() - began) / 1000) + "s");
  return run(rule, from);
});
const heldAll = new Float64Array(days);
const indexMoves = new Float64Array(days);
for (let t = from; t < size; t++) {
  let [sum, count] = [0, 0];
  for (let k = 0; k < N; k++) {
    if (!(memberAt[t - 1] as Uint8Array)[k]) continue;
    const [now, before] = [
      (fill[k] as Float64Array)[t] as number,
      (fill[k] as Float64Array)[t - 1] as number,
    ];
    if (now > 0 && before > 0) {
      sum += now / before - 1;
      count++;
    }
  }
  heldAll[t - from] = count ? sum / count : 0;
  indexMoves[t - from] = (index[t] as number) / (index[t - 1] as number) - 1;
}
type Stats = { yearly: number; deepest: number; sharpe: number };
function statsOf(changes: Float64Array, a: number, b: number): Stats {
  let [level, high, deepest, sum, squares] = [1, 1, 0, 0, 0];
  for (let i = a; i < b; i++) {
    const change = changes[i] as number;
    level *= 1 + change;
    high = Math.max(high, level);
    deepest = Math.min(deepest, level / high - 1);
    sum += change;
    squares += change * change;
  }
  const n = b - a;
  const spread = Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2));
  return {
    yearly: level ** (252 / n) - 1,
    deepest,
    sharpe: spread ? (sum / n / spread) * Math.sqrt(252) : 0,
  };
}
const yearOf = (i: number) => (read.calendar[from + i] as string).slice(0, 4);
const years = [...new Set(Array.from({ length: days }, (_, i) => yearOf(i)))];
const span = (year: string) => {
  let [a, b] = [-1, -1];
  for (let i = 0; i < days; i++)
    if (yearOf(i) === year) {
      if (a < 0) a = i;
      b = i + 1;
    }
  return [a, b] as const;
};
const score = (changes: Float64Array, a: number, b: number) => {
  const s = statsOf(changes, a, b);
  return s.sharpe + (s.deepest < 0 ? Math.min(3, s.yearly / -s.deepest) : 0) * 0.5;
};
const WINDOW = 5;
const families = [...new Set(rules.map((one) => one.family))];
const walked = {
  best: new Float64Array(days),
  top: new Float64Array(days),
  family: new Map(families.map((family) => [family, new Float64Array(days)])),
};
const picks: string[] = [];
const percent = (value: number) => (value >= 0 ? "+" : "") + (value * 100).toFixed(1) + "%";
for (const year of years.slice(WINDOW)) {
  const [a, b] = span(year);
  const [first] = span(years[years.indexOf(year) - WINDOW] as string);
  const ranked = rules
    .map((_, k) => ({ k, score: score(runs[k] as Float64Array, first, a) }))
    .sort((x, y) => y.score - x.score);
  const ten = ranked.slice(0, 10);
  for (let i = a; i < b; i++) {
    walked.best[i] = (runs[(ranked[0] as (typeof ranked)[number]).k] as Float64Array)[i] as number;
    walked.top[i] = ten.reduce((sum, one) => sum + ((runs[one.k] as Float64Array)[i] as number), 0) / 10;
  }
  for (const family of families) {
    const best = ranked.find((one) => (rules[one.k] as Rule).family === family) as (typeof ranked)[number];
    for (let i = a; i < b; i++)
      (walked.family.get(family) as Float64Array)[i] = (runs[best.k] as Float64Array)[i] as number;
  }
  const grown = (changes: Float64Array) => statsOf(changes, a, b).yearly * ((b - a) / 252);
  picks.push(
    "  " +
      year +
      "  " +
      percent(grown(walked.best)).padStart(7) +
      " / " +
      percent(grown(walked.top)).padStart(7) +
      " / " +
      percent(grown(heldAll)).padStart(7) +
      " / " +
      percent(grown(indexMoves)).padStart(7) +
      "   " +
      (rules[(ranked[0] as (typeof ranked)[number]).k] as Rule).name,
  );
}
const [oos] = span(years[WINDOW] as string);
const sharpes = runs.map((one) => statsOf(one, 0, days).sharpe);
const curve = (changes: Float64Array, a: number) => {
  const out = [1];
  for (let i = a; i < days; i++) out.push((out.at(-1) as number) * (1 + (changes[i] as number)));
  return out;
};
const lines: string[] = [];
const say = (line = "") => lines.push(line);
const row = (name: string, changes: Float64Array, a: number, luck = true) => {
  const s = statsOf(changes, a, days);
  const chance = luck ? luckOf(curve(changes, a), sharpes) : null;
  return (
    "  " +
    name.padEnd(64) +
    percent(s.yearly).padStart(8) +
    percent(s.deepest).padStart(9) +
    s.sharpe.toFixed(2).padStart(7) +
    (chance ? (Math.round((chance.deflated ?? chance.real) * 100) + "%").padStart(9) : "        -")
  );
};
say(
  "SWING LAB: " +
    rules.length +
    " short-horizon rules on the 200 most traded shares as they stood each month; decided on the close, traded at the next open, 0.22% a side.",
);
say(
  "Whole period " +
    read.calendar[from] +
    " to " +
    read.calendar[size - 1] +
    "; out of sample from " +
    read.calendar[from + oos] +
    " (each year's choice uses the 5 years before it only).",
);
say();
say("Out of sample:".padEnd(66) + "  a year     fall Sharpe not luck");
say(row("walk-forward: the best rule each year", walked.best, oos));
say(row("walk-forward: the ten best, in equal parts", walked.top, oos));
for (const family of families)
  say(row("walk-forward: the best of family " + family, walked.family.get(family) as Float64Array, oos));
say(row("the 200 held in equal parts", heldAll, oos, false));
say(row("NIFTY 50", indexMoves, oos, false));
say();
say("Year by year (best / ten best / list held / NIFTY 50), and the rule chosen for it:");
for (const pick of picks) say(pick);
say();
say("Each family, the average of all its rules over the out-of-sample years:");
for (const family of families) {
  const of = runs
    .filter((_, k) => (rules[k] as Rule).family === family)
    .map((one) => statsOf(one, oos, days));
  const mean = (pick: (s: Stats) => number) => of.reduce((sum, one) => sum + pick(one), 0) / of.length;
  say(
    "  " +
      family.padEnd(10) +
      String(of.length).padStart(4) +
      " rules  " +
      percent(mean((s) => s.yearly)).padStart(7) +
      " a year  fall " +
      percent(mean((s) => s.deepest)).padStart(7) +
      "  Sharpe " +
      mean((s) => s.sharpe).toFixed(2) +
      "  best Sharpe " +
      Math.max(...of.map((s) => s.sharpe)).toFixed(2),
  );
}
say();
say(
  "For reference only, the 20 that look best over the out-of-sample years WITH hindsight (the best of " +
    rules.length +
    ": not a result):",
);
const ranked = runs
  .map((one, k) => ({ k, s: statsOf(one, oos, days) }))
  .sort((x, y) => y.s.sharpe - x.s.sharpe);
for (const { k } of ranked.slice(0, 20))
  say(
    row((rules[k] as Rule).name.slice(0, 64), runs[k] as Float64Array, oos) +
      "\n      " +
      (rules[k] as Rule).name,
  );
say();
say("Since 2022 only (the last five years), the same 20:");
const recent = read.calendar.findIndex((date) => date >= "2022-01-01") - from;
for (const { k } of ranked.slice(0, 20))
  say(row((rules[k] as Rule).name.slice(0, 64), runs[k] as Float64Array, recent, false));
say(row("the 200 held in equal parts", heldAll, recent, false));
say(row("NIFTY 50", indexMoves, recent, false));
await fs.writeFile(dir + "/report-swing.txt", lines.join("\n"));
console.log(lines.join("\n"));
