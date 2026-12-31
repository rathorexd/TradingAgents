// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The intraday lab: many variants of the intraday tactics (opening range, the day's direction, the last hour,
 * gaps, the day's average price; each followed and faded) on a year of one-minute candles of the most traded
 * shares, after charges. The first two thirds of the days choose; the last third shows what the choice was worth.
 * bun scripts/lab-intraday.ts [shares=40] [months=12]
 */
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Minute } from "../src/data/india/upstox.js";
import { Upstox } from "../src/data/india/upstox.js";
import { testTactics } from "../src/intraday/book.js";
import { IntradayDesk } from "../src/intraday/desk.js";
import { minuteOf, OPEN, type Signal, type Tactic } from "../src/intraday/tactics.js";

const option = (word: string, otherwise: number) =>
  Number(process.argv.find((one) => one.startsWith(word + "="))?.split("=")[1] ?? otherwise);
const [COUNT, MONTHS] = [option("shares", 40), option("months", 12)];
const home = join(homedir(), ".tauric", "tradingagents");
const up = new Upstox({ home });
const desk = new IntradayDesk(up, home);
const at = (hour: number, minute: number) => hour * 60 + minute;
const FAR = 9;

const tactics: (Tactic & { family: string })[] = [];
const add = (family: string, id: string, start: Tactic["start"]) =>
  tactics.push({ family, id, name: id, idea: "", start });
function range(minutes: number) {
  let [high, low] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  return (bars: readonly Minute[]) => {
    const bar = bars.at(-1) as Minute;
    if (minuteOf((bars[0] as Minute).t) > OPEN + 2) return undefined;
    if (minuteOf(bar.t) < OPEN + minutes) {
      high = Math.max(high, bar.high);
      low = Math.min(low, bar.low);
      return undefined;
    }
    return { high, low };
  };
}
const flip = (signal: Signal, price: number): Signal => ({
  side: signal.side === "long" ? "short" : "long",
  stop: price + (price - signal.stop),
  target:
    signal.target > price * 5 || signal.target < price / 5
      ? signal.side === "long"
        ? price / FAR
        : price * FAR
      : price - (signal.target - price) / 2,
  why: "against: " + signal.why,
});

// The first minutes' range broken.
for (const span of [15, 30, 60])
  for (const stopAt of ["mid", "far"] as const)
    for (const reach of [1.5, 3, 0])
      for (const until of [at(11, 30), at(13, 30)])
        for (const fade of [false, true])
          add(
            "orb",
            "orb " +
              span +
              "m stop " +
              stopAt +
              " target " +
              (reach || "none") +
              " until " +
              until +
              (fade ? " FADED" : ""),
            () => {
              const first = range(span);
              let done = false;
              return (bars) => {
                const found = first(bars);
                const bar = bars.at(-1) as Minute;
                if (!found || done || minuteOf(bar.t) > until) return undefined;
                const width = (found.high - found.low) / (bars[0] as Minute).open;
                if (width < 0.003 || width > 0.03) return undefined;
                const long = bar.close > found.high;
                if (!long && !(bar.close < found.low)) return undefined;
                done = true;
                const stop = stopAt === "mid" ? (found.high + found.low) / 2 : long ? found.low : found.high;
                const risk = Math.abs(bar.close - stop);
                const signal: Signal = {
                  side: long ? "long" : "short",
                  stop,
                  target: reach
                    ? bar.close + (long ? 1 : -1) * reach * risk
                    : long
                      ? bar.close * FAR
                      : bar.close / FAR,
                  why: "range of " + span + " minutes broken",
                };
                return fade ? flip(signal, bar.close) : signal;
              };
            },
          );
// The day's direction at a set time, held to the close.
for (const least of [0.005, 0.01, 0.015])
  for (const when of [at(10, 15), at(11, 15), at(12, 30)])
    for (const stop of [0.005, 0.01])
      for (const fade of [false, true])
        add(
          "daymove",
          "day move " + least * 100 + "% at " + when + " stop " + stop * 100 + "%" + (fade ? " FADED" : ""),
          (before) => (bars) => {
            const bar = bars.at(-1) as Minute;
            if (!before || minuteOf(bar.t) !== when) return undefined;
            const day = bar.close / before.close - 1;
            if (Math.abs(day) < least) return undefined;
            const long = day > 0 !== fade;
            return {
              side: long ? "long" : "short",
              stop: bar.close * (long ? 1 - stop : 1 + stop),
              target: long ? bar.close * FAR : bar.close / FAR,
              why: "day move",
            };
          },
        );
// The last part of the day follows (or reverses) the day.
for (const least of [0.005, 0.01, 0.015, 0.02])
  for (const when of [at(13, 59), at(14, 29), at(14, 59)])
    for (const fade of [false, true])
      add(
        "lastpart",
        "last part " + least * 100 + "% from " + (when + 1) + (fade ? " FADED" : ""),
        (before) => (bars) => {
          const bar = bars.at(-1) as Minute;
          if (!before || minuteOf(bar.t) !== when) return undefined;
          const day = bar.close / before.close - 1;
          if (Math.abs(day) < least) return undefined;
          const long = day > 0 !== fade;
          return {
            side: long ? "long" : "short",
            stop: bar.close * (long ? 0.993 : 1.007),
            target: long ? bar.close * FAR : bar.close / FAR,
            why: "last part",
          };
        },
      );
// A gap at the open, followed once the first 15 minutes break its way, or faded once they break against it.
for (const least of [0.01, 0.02])
  for (const mode of ["go", "fade"] as const)
    add("gap", "gap " + least * 100 + "% " + mode, (before) => {
      const first = range(15);
      let done = false;
      return (bars) => {
        const found = first(bars);
        const bar = bars.at(-1) as Minute;
        if (!found || !before || done || minuteOf(bar.t) > at(11, 0)) return undefined;
        const gap = (bars[0] as Minute).open / before.close - 1;
        if (Math.abs(gap) < least || Math.abs(gap) > 0.06) return undefined;
        const up = gap > 0;
        const broke = bar.close > found.high ? 1 : bar.close < found.low ? -1 : 0;
        if (!broke) return undefined;
        if (mode === "go" ? broke !== (up ? 1 : -1) : broke !== (up ? -1 : 1)) return undefined;
        done = true;
        const long = broke > 0;
        const stop = long ? found.low : found.high;
        return {
          side: long ? "long" : "short",
          stop,
          target: mode === "fade" ? before.close : bar.close + (long ? 2 : -2) * Math.abs(bar.close - stop),
          why: "gap " + mode,
        };
      };
    });
// Far from the day's average price: traded back to it, or followed away from it.
for (const away of [0.01, 0.015, 0.02, 0.03])
  for (const mode of ["back", "away"] as const)
    add("vwap", "vwap " + away * 100 + "% " + mode, () => {
      let [money, units, done] = [0, 0, false];
      return (bars) => {
        const bar = bars.at(-1) as Minute;
        money += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
        units += bar.volume;
        const mean = units ? money / units : bar.close;
        const minute = minuteOf(bar.t);
        if (done || minute < at(10, 30) || minute > at(14, 30)) return undefined;
        const gone = bar.close / mean - 1;
        if (Math.abs(gone) < away) return undefined;
        done = true;
        const long = mode === "back" ? gone < 0 : gone > 0;
        const risk = bar.close * away * 0.5;
        return {
          side: long ? "long" : "short",
          stop: bar.close + (long ? -risk : risk),
          target: mode === "back" ? mean : long ? bar.close * FAR : bar.close / FAR,
          why: "vwap " + mode,
        };
      };
    });

const shares = await desk.liquid(COUNT);
const to = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const from = new Date(Date.now() - Math.round(MONTHS * 30.5) * 86_400_000).toISOString().slice(0, 10);
const minutes = new Map<string, Minute[]>();
for (const symbol of shares) {
  try {
    minutes.set(symbol, await up.minutes("XNSE:" + symbol, from, to));
  } catch (error) {
    console.log("  " + symbol + " left out: " + (error instanceof Error ? error.message : error));
  }
  if (minutes.size % 10 === 0) console.log("  minutes read for " + minutes.size + " shares");
}
console.log(tactics.length + " tactics on " + minutes.size + " shares from " + from + " to " + to);
const began = Date.now();
const { days, trades } = testTactics(tactics, minutes);
console.log(
  "played in " +
    Math.round((Date.now() - began) / 1000) +
    "s: " +
    days.length +
    " days, " +
    trades.length +
    " trades",
);
const split = days[Math.floor((days.length * 2) / 3)] as string;
const dayOf = (t: number) => new Date(t + 5.5 * 3_600_000).toISOString().slice(0, 10);
type Part = { trades: number; net: number; gross: number; won: number; t: number };
const part = (list: typeof trades): Part => {
  const n = list.length;
  const net = list.reduce((sum, one) => sum + one.net, 0);
  const mean = n ? net / n : 0;
  const spread = n > 1 ? Math.sqrt(list.reduce((sum, one) => sum + (one.net - mean) ** 2, 0) / (n - 1)) : 0;
  return {
    trades: n,
    net,
    gross: net + list.reduce((sum, one) => sum + one.charges, 0),
    won: list.filter((one) => one.net > 0).length,
    t: spread ? (mean / spread) * Math.sqrt(n) : 0,
  };
};
const by = new Map<string, typeof trades>();
for (const trade of trades) {
  if (dayOf(trade.left.t) === days[0]) continue;
  const list = by.get(trade.tactic) ?? [];
  if (!list.length) by.set(trade.tactic, list);
  list.push(trade);
}
const table = tactics.map((tactic) => {
  const list = by.get(tactic.id) ?? [];
  return {
    tactic,
    all: part(list),
    before: part(list.filter((one) => dayOf(one.left.t) < split)),
    after: part(list.filter((one) => dayOf(one.left.t) >= split)),
  };
});
const rupees = (value: number) =>
  (value < 0 ? "-" : "+") + "Rs " + Math.round(Math.abs(value)).toLocaleString("en-IN");
const lines: string[] = [];
const say = (line = "") => lines.push(line);
say(
  "INTRADAY LAB: " +
    tactics.length +
    " tactics on " +
    minutes.size +
    " shares, " +
    days.length +
    " sessions " +
    days[0] +
    " to " +
    days.at(-1) +
    ", one-minute candles, after charges.",
);
say(
  "Each has an account of Rs 10,00,000 that risks 0.25% a trade. Chosen on the days before " +
    split +
    ", shown on the days from it.",
);
say();
const enough = table.filter((one) => one.before.trades >= 30);
say(
  "Made money after charges over the whole period: " +
    table.filter((one) => one.all.net > 0 && one.all.trades >= 30).length +
    " of " +
    table.filter((one) => one.all.trades >= 30).length +
    ". Before charges: " +
    table.filter((one) => one.all.gross > 0 && one.all.trades >= 30).length +
    ".",
);
say(
  "Made money both before and after " +
    split +
    ": " +
    enough.filter((one) => one.before.net > 0 && one.after.net > 0).length +
    " of " +
    enough.length +
    ".",
);
say();
say("The 15 best before " + split + " (by how sure their gain was), and what they did after:");
for (const one of [...enough].sort((a, b) => b.before.t - a.before.t).slice(0, 15))
  say(
    "  " +
      one.tactic.id.padEnd(52) +
      " before " +
      rupees(one.before.net).padStart(13) +
      " in " +
      String(one.before.trades).padStart(5) +
      " (t " +
      one.before.t.toFixed(1) +
      ")   after " +
      rupees(one.after.net).padStart(13) +
      " in " +
      String(one.after.trades).padStart(5) +
      " (t " +
      one.after.t.toFixed(1) +
      ")",
  );
say();
say(
  "Each family (all its tactics together): made money of how many, the average result, and before charges:",
);
for (const family of [...new Set(tactics.map((one) => one.family))]) {
  const of = table.filter((one) => one.tactic.family === family);
  for (const [label, pick] of [
    ["followed", (id: string) => !/FADED|fade|back/.test(id)],
    ["faded", (id: string) => /FADED|fade|back/.test(id)],
  ] as const) {
    const list = of.filter((one) => pick(one.tactic.id));
    if (!list.length) continue;
    say(
      "  " +
        (family + " " + label).padEnd(20) +
        String(list.filter((one) => one.all.net > 0).length).padStart(3) +
        " of " +
        String(list.length).padStart(3) +
        "   average " +
        rupees(list.reduce((sum, one) => sum + one.all.net, 0) / list.length).padStart(13) +
        "   before charges " +
        rupees(list.reduce((sum, one) => sum + one.all.gross, 0) / list.length).padStart(13) +
        "   trades " +
        Math.round(list.reduce((sum, one) => sum + one.all.trades, 0) / list.length),
    );
  }
}
say();
say("The 15 best over the whole period WITH hindsight (the best of " + tactics.length + ": not a result):");
for (const one of [...table]
  .filter((x) => x.all.trades >= 30)
  .sort((a, b) => b.all.t - a.all.t)
  .slice(0, 15))
  say(
    "  " +
      one.tactic.id.padEnd(52) +
      rupees(one.all.net).padStart(13) +
      " in " +
      String(one.all.trades).padStart(5) +
      ", won " +
      Math.round((100 * one.all.won) / one.all.trades) +
      "%, t " +
      one.all.t.toFixed(1) +
      "; before " +
      rupees(one.before.net) +
      ", after " +
      rupees(one.after.net),
  );
await fs.writeFile(join(homedir(), ".cache", "ta-lab", "report-intraday.txt"), lines.join("\n"));
console.log(lines.join("\n"));
