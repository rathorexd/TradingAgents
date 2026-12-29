// Research data: every listed share's daily prices over many years, reduced to those that were ever among the 200
// most traded, aligned to the index's calendar, and written as one file for the lab to read quickly.
import { promises as fs } from "node:fs";
import { SwingDesk } from "../src/swing/desk.js";
import { mostTraded } from "../src/swing/walk.js";

const years = Number(process.argv[2] ?? 17);
const out = process.argv[3] ?? `${process.env.HOME}/.cache/ta-lab/data.json`;
const desk = new SwingDesk({ home: `${process.env.HOME}/.tauric/tradingagents` });
// biome-ignore lint/suspicious/noExplicitAny: a research script reaching the desk's loader
const { shares, index } = await (desk as any).load("top200", Math.round(years * 365.25));
const member = mostTraded(shares);
const calendar: string[] = index.dates;
const at = new Map(calendar.map((date, i) => [date, i]));
const months = [...new Set(calendar.map((date) => date.slice(0, 7)))];
const kept = shares.filter((one: { symbol: string }) => member.ever.has(one.symbol));
const round = (value: number) => Math.round(value * 100) / 100;
const data = {
  calendar,
  index: index.close.map(round),
  months: Object.fromEntries(
    months.map((month) => [
      month,
      kept.flatMap((one: { symbol: string }, k: number) => (member(one.symbol, `${month}-15`) ? [k] : [])),
    ]),
  ),
  shares: kept.map(
    (p: {
      symbol: string;
      name: string;
      dates: string[];
      open: number[];
      close: number[];
      volume: number[];
    }) => {
      const t = p.dates.map((date) => at.get(date) ?? -1);
      return { symbol: p.symbol, name: p.name, t, open: p.open.map(round), close: p.close.map(round) };
    },
  ),
};
await fs.mkdir(out.replace(/\/[^/]+$/, ""), { recursive: true });
await fs.writeFile(out, JSON.stringify(data));
console.log(
  `wrote ${out}: ${calendar[0]} to ${calendar.at(-1)}, ${calendar.length} sessions, ${kept.length} of ${shares.length} shares`,
);
