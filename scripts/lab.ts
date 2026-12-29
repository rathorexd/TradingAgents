// The lab: every configuration of the monthly portfolio run over the whole past once, then chosen walk-forward
// (the best of the years before each year, traded in that year), so that the result reported was never seen by
// the choice. Writes the report and the configuration to trade now.
import { promises as fs } from "node:fs";
import { type Config, nameOf, type Panel, runConfig, statsOf } from "../src/swing/portfolio.js";
import { luckOf } from "../src/swing/walk.js";

const dir = `${process.env.HOME}/.cache/ta-lab`;
const read = JSON.parse(await fs.readFile(`${dir}/data.json`, "utf8")) as {
  calendar: string[];
  index: number[];
  months: Record<string, number[]>;
  shares: { symbol: string; name: string; t: number[]; open: number[]; close: number[] }[];
};
const size = read.calendar.length;
const panel: Panel = {
  calendar: read.calendar,
  index: Float64Array.from(read.index),
  members: new Map(Object.entries(read.months)),
  shares: read.shares.map((one) => {
    const [open, close, fill] = [
      new Float64Array(size).fill(Number.NaN),
      new Float64Array(size).fill(Number.NaN),
      new Float64Array(size).fill(Number.NaN),
    ];
    one.t.forEach((t, i) => {
      if (t < 0) return;
      open[t] = one.open[i] as number;
      close[t] = one.close[i] as number;
    });
    let last = Number.NaN;
    for (let t = 0; t < size; t++) {
      if (!Number.isNaN(close[t] as number)) last = close[t] as number;
      fill[t] = last;
    }
    return { symbol: one.symbol, name: one.name, open, close, fill };
  }),
};

const configs: Config[] = [];
const signals: Pick<Config, "signal" | "look" | "skip">[] = [
  { signal: "mom", look: 63, skip: 0 },
  { signal: "mom", look: 126, skip: 0 },
  { signal: "mom", look: 126, skip: 21 },
  { signal: "mom", look: 252, skip: 0 },
  { signal: "mom", look: 252, skip: 21 },
  { signal: "riskmom", look: 126, skip: 0 },
  { signal: "riskmom", look: 252, skip: 21 },
  { signal: "momlowvol", look: 126, skip: 0 },
  { signal: "momlowvol", look: 252, skip: 21 },
  { signal: "lowvol", look: 252, skip: 0 },
];
for (const signal of signals)
  for (const hold of [10, 20, 30])
    for (const trend of [false, true])
      for (const regime of ["none", "trend", "calm"] as const)
        for (const weight of ["equal", "risk"] as const)
          for (const target of [null, 0.15]) configs.push({ ...signal, hold, trend, regime, weight, target });

// Everything starts when the first members exist and a year of prices lies behind them.
const firstMonth = [...panel.members.entries()].find(([, list]) => list.length >= 150)?.[0] ?? "";
const from = Math.max(260, panel.calendar.findIndex((date) => date.slice(0, 7) > firstMonth) + 260);
const days = size - from;
console.log(
  `${configs.length} configurations, ${panel.calendar[from]} to ${panel.calendar[size - 1]}, ${panel.shares.length} shares`,
);
const started = Date.now();
const runs = configs.map((config, i) => {
  if (i % 60 === 0) console.log(`  ${i} done, ${Math.round((Date.now() - started) / 1000)}s`);
  return runConfig(panel, config, from);
});

// What they are measured against: the members held in equal parts (rebalanced daily), and the index.
const held = new Float64Array(days);
const index = new Float64Array(days);
for (let t = from + 1; t < size; t++) {
  const members = panel.members.get((panel.calendar[t - 1] as string).slice(0, 7)) ?? [];
  let [sum, count] = [0, 0];
  for (const k of members) {
    const fill = (panel.shares[k] as Panel["shares"][number]).fill;
    const [now, before] = [fill[t] as number, fill[t - 1] as number];
    if (now > 0 && before > 0) {
      sum += now / before - 1;
      count++;
    }
  }
  held[t - from] = count ? sum / count : 0;
  index[t - from] = (panel.index[t] as number) / (panel.index[t - 1] as number) - 1;
}

// Walk-forward: each year's configuration is the one with the best score over the WINDOW years before it.
const WINDOW = 5;
const yearOf = (i: number) => (panel.calendar[from + i] as string).slice(0, 4);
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
// The score: return for the depth of the fall and for the bumps, both; neither alone.
const score = (changes: Float64Array, a: number, b: number) => {
  const s = statsOf(changes, a, b);
  return s.sharpe + (s.deepest < 0 ? Math.min(3, s.yearly / -s.deepest) : 0) * 0.5;
};
const walked = { best: new Float64Array(days), top: new Float64Array(days) };
const picks: {
  year: string;
  best: string;
  topYear: number;
  bestYear: number;
  held: number;
  index: number;
}[] = [];
for (const year of years.slice(WINDOW)) {
  const [a, b] = span(year);
  const [first] = span(years[years.indexOf(year) - WINDOW] as string);
  const ranked = configs
    .map((_, k) => ({ k, score: score(runs[k] as Float64Array, first, a) }))
    .sort((x, y) => y.score - x.score);
  const top = ranked.slice(0, 10);
  for (let i = a; i < b; i++) {
    walked.best[i] = (runs[(ranked[0] as (typeof ranked)[number]).k] as Float64Array)[i] as number;
    walked.top[i] =
      top.reduce((sum, one) => sum + ((runs[one.k] as Float64Array)[i] as number), 0) / top.length;
  }
  const grown = (changes: Float64Array) => {
    let level = 1;
    for (let i = a; i < b; i++) level *= 1 + (changes[i] as number);
    return level - 1;
  };
  picks.push({
    year,
    best: nameOf(configs[(ranked[0] as (typeof ranked)[number]).k] as Config),
    bestYear: grown(walked.best),
    topYear: grown(walked.top),
    held: grown(held),
    index: grown(index),
  });
}
const [oos] = span(years[WINDOW] as string);
const percent = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
const curve = (changes: Float64Array, a: number) => {
  const out = [1];
  for (let i = a; i < days; i++) out.push((out.at(-1) as number) * (1 + (changes[i] as number)));
  return out;
};
const all = configs.map((config, k) => ({
  config,
  k,
  full: statsOf(runs[k] as Float64Array),
  out: statsOf(runs[k] as Float64Array, oos),
}));
const ratios = all.map((one) => one.out.sharpe);
const line = (name: string, changes: Float64Array, trials: number[] = []) => {
  const s = statsOf(changes, oos);
  const luck = luckOf(curve(changes, oos), trials);
  return `  ${name.padEnd(46)}${percent(s.yearly).padStart(8)}${percent(s.deepest).padStart(8)}${s.sharpe.toFixed(2).padStart(7)}${(luck?.deflated === null || !luck ? "-" : `${(luck.deflated * 100).toFixed(0)}%`).padStart(9)}`;
};
// The configurations for now: the best tenth over every year so far. Of the ways of choosing tried below, the
// longest window with the widest choice was the steadiest; it is also the one that leans least on any one result.
const WIDE = Math.round(configs.length / 10);
const now = configs
  .map((_, k) => ({ k, score: score(runs[k] as Float64Array, 0, days) }))
  .sort((x, y) => y.score - x.score);
const chosen = now.slice(0, WIDE).map((one) => configs[one.k] as Config);
const families = new Map<string, number>();
for (const config of chosen) {
  const id = `${config.signal} ${config.look}/${config.skip}, regime ${config.regime}`;
  families.set(id, (families.get(id) ?? 0) + 1);
}
const report = [
  `LAB: ${configs.length} configurations of the monthly portfolio on the 200 most traded shares as they stood each month.`,
  `Full period ${panel.calendar[from]} to ${panel.calendar[size - 1]}; out of sample from ${panel.calendar[from + oos]} (each year's choice uses the ${WINDOW} years before it only).`,
  "",
  `Out of sample, ${panel.calendar[from + oos]} to ${panel.calendar[size - 1]}:`,
  `  ${"".padEnd(46)}${"a year".padStart(8)}${"fall".padStart(8)}${"Sharpe".padStart(7)}${"not luck".padStart(9)}`,
  line("walk-forward: the best configuration each year", walked.best, ratios),
  line("walk-forward: the ten best, in equal parts", walked.top, ratios),
  line("the 200 held in equal parts", held),
  line("NIFTY 50", index),
  "",
  "Year by year (best / ten best / list held / NIFTY 50), and the configuration chosen for it:",
  ...picks.map(
    (one) =>
      `  ${one.year}  ${percent(one.bestYear).padStart(7)} / ${percent(one.topYear).padStart(7)} / ${percent(one.held).padStart(7)} / ${percent(one.index).padStart(7)}   ${one.best}`,
  ),
  "",
  "For reference only, the ten that look best over the same out-of-sample years WITH hindsight (not a result: the best of many):",
  ...[...all]
    .sort((x, y) => y.out.sharpe - x.out.sharpe)
    .slice(0, 10)
    .map((one) => line(nameOf(one.config), runs[one.k] as Float64Array, ratios)),
  "",
  "What each choice is worth on average over the out-of-sample years (all configurations with it):",
  ...(["signal", "hold", "trend", "regime", "weight", "target"] as const).flatMap((key) => {
    const groups = new Map<string, number[]>();
    for (const one of all) {
      const id =
        key === "signal"
          ? `${one.config.signal} ${one.config.look}/${one.config.skip}`
          : String(one.config[key]);
      groups.set(id, [...(groups.get(id) ?? []), one.k]);
    }
    return [...groups].map(([id, list]) => {
      const mean = (pick: (k: number) => number) => list.reduce((sum, k) => sum + pick(k), 0) / list.length;
      return `  ${`${key}: ${id}`.padEnd(30)}${percent(mean((k) => (all[k] as (typeof all)[number]).out.yearly)).padStart(8)} a year  fall ${percent(mean((k) => (all[k] as (typeof all)[number]).out.deepest)).padStart(7)}  Sharpe ${mean((k) => (all[k] as (typeof all)[number]).out.sharpe).toFixed(2)}`;
    });
  }),
  "",
  `To trade now: the ${WIDE} best over every year so far, in equal parts. They are:`,
  ...[...families].sort((x, y) => y[1] - x[1]).map(([id, count]) => `  ${count} of ${id}`),
].join("\n");
// How much the way of choosing matters: the same walk with other windows (0: every year so far) and sizes.
const variants: string[] = [];
const variantRatios: number[] = [];
const variantRuns: { name: string; changes: Float64Array }[] = [];
for (const window of [3, 5, 8, 0])
  for (const size of [1, 10, 30, 72]) {
    const changes = new Float64Array(days);
    for (const year of years.slice(8)) {
      const [a, b] = span(year);
      const [first] = span(years[window ? years.indexOf(year) - window : 0] as string);
      const top = configs
        .map((_, k) => ({ k, score: score(runs[k] as Float64Array, first, a) }))
        .sort((x, y) => y.score - x.score)
        .slice(0, size);
      for (let i = a; i < b; i++)
        changes[i] =
          top.reduce((sum, one) => sum + ((runs[one.k] as Float64Array)[i] as number), 0) / top.length;
    }
    variantRuns.push({ name: `window ${window || "all"}, the ${size} best`, changes });
  }
const late = span(years[8] as string)[0];
for (const one of variantRuns) variantRatios.push(statsOf(one.changes, late).sharpe);
for (const one of variantRuns) {
  const s = statsOf(one.changes, late);
  const luck = luckOf(curve(one.changes, late), variantRatios);
  variants.push(
    `  ${one.name.padEnd(46)}${percent(s.yearly).padStart(8)}${percent(s.deepest).padStart(8)}${s.sharpe.toFixed(2).padStart(7)}${(luck?.deflated === null || !luck ? "-" : `${(luck.deflated * 100).toFixed(0)}%`).padStart(9)}`,
  );
}
const lateOf = (changes: Float64Array) => {
  const s = statsOf(changes, late);
  return `${percent(s.yearly).padStart(8)}${percent(s.deepest).padStart(8)}${s.sharpe.toFixed(2).padStart(7)}`;
};
const extra = [
  "",
  `The way of choosing itself, from ${panel.calendar[from + late]} (so that an 8-year window has its years):`,
  `  ${"".padEnd(46)}${"a year".padStart(8)}${"fall".padStart(8)}${"Sharpe".padStart(7)}${"not luck".padStart(9)}`,
  ...variants,
  `  ${"the 200 held in equal parts".padEnd(46)}${lateOf(held)}`,
  `  ${"NIFTY 50".padEnd(46)}${lateOf(index)}`,
].join("\n");
await fs.writeFile(`${dir}/report.txt`, report + extra);
console.log(extra);

await fs.writeFile(
  `${dir}/chosen.json`,
  JSON.stringify({ made: panel.calendar[size - 1], window: "all", configs: chosen }),
);
console.log(report);
console.log(`\n${Math.round((Date.now() - started) / 1000)}s`); // The chosen set under harder conditions, over the whole period (it was chosen on this period: read the
// differences between the lines, not their level).
const together = (list: Float64Array[]) => {
  const out = new Float64Array(days);
  for (let d = 0; d < days; d++)
    out[d] = list.reduce((sum, one) => sum + (one[d] as number), 0) / list.length;
  return out;
};
const stress = (name: string, options: { cost?: number; day?: number }) => {
  const s = statsOf(together(chosen.map((config) => runConfig(panel, config, from, options))));
  return `  ${name.padEnd(46)}${percent(s.yearly).padStart(8)}${percent(s.deepest).padStart(8)}${s.sharpe.toFixed(2).padStart(7)}`;
};
const whole = (name: string, changes: Float64Array) => {
  const s = statsOf(changes);
  return `  ${name.padEnd(46)}${percent(s.yearly).padStart(8)}${percent(s.deepest).padStart(8)}${s.sharpe.toFixed(2).padStart(7)}`;
};
const hard = [
  "",
  `The chosen ${WIDE} together, ${panel.calendar[from]} to ${panel.calendar[size - 1]}, under harder conditions:`,
  `  ${"".padEnd(46)}${"a year".padStart(8)}${"fall".padStart(8)}${"Sharpe".padStart(7)}`,
  stress("as tested (costs 0.22% a trade)", {}),
  stress("costs doubled", { cost: 0.0044 }),
  stress("costs tripled", { cost: 0.0066 }),
  stress("set on the 6th session of the month", { day: 5 }),
  stress("set on the 11th session of the month", { day: 10 }),
  stress("set on the 16th session of the month", { day: 15 }),
  whole("the 200 held in equal parts", held),
  whole("NIFTY 50", index),
].join("\n");
await fs.appendFile(`${dir}/report.txt`, hard);
console.log(hard);
