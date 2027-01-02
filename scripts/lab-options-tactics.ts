// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The live option tactics (src/options/live.ts) on the past: every session of every weekly expiry read by
 * scripts/lab-options-data.ts, minute by minute, through the same code that runs on the live ticks. A contract's
 * bid and ask are its minute's close less and plus half a spread (0.5% of the premium, five paise at least); the
 * underlying is the forward price by put-call parity. bun scripts/lab-options-tactics.ts [NIFTY] [lot=65]
 */
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { impliedVolatility } from "../src/compute/options.js";
import { type LiveTrade, OPTION_TACTICS, OptionLive } from "../src/options/live.js";

const NAME = process.argv[2] ?? "NIFTY";
const LOT = Number(process.argv.find((word) => word.startsWith("lot="))?.slice(4) ?? 65);
const dir = join(homedir(), ".cache", "ta-lab", "options");
const [OPEN, DAY] = [555, 376];
/** Strikes each side of the money given a bid and ask each minute, and how old a trade may be to count as a market. */
const [SPAN, FRESH] = [8, 5];
const slip = (price: number) => Math.max(0.05, price * 0.005);
const dayName = (stamp: number) => new Date((stamp + 330) * 60_000).toISOString().slice(0, 10);
const rupees = (value: number) =>
  `${value < 0 ? "-" : "+"}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

type Played = LiveTrade & { day: string };
const trades: Played[] = [];
const files = (await fs.readdir(join(dir, NAME))).filter((file) => file.endsWith(".json")).sort();
let [sessions, before] = [0, ""];
const started = Date.now();
for (const file of files) {
  const read = JSON.parse(await fs.readFile(join(dir, NAME, file), "utf8")) as {
    expiry: string;
    contracts: Record<string, number[][]>;
  };
  // By day, each contract's close of every minute of the session.
  const days = new Map<string, Map<string, Float32Array>>();
  for (const [id, rows] of Object.entries(read.contracts))
    for (const row of rows) {
      const stamp = row[0] as number;
      const day = dayName(stamp);
      const minute = ((stamp + 330) % 1440) - OPEN;
      // The nearest expiry is the one traded: the days after the expiry before this one.
      if (day <= before || day > read.expiry || minute < 0 || minute >= DAY) continue;
      let contracts = days.get(day);
      if (!contracts) {
        contracts = new Map();
        days.set(day, contracts);
      }
      let series = contracts.get(id);
      if (!series) {
        series = new Float32Array(DAY).fill(Number.NaN);
        contracts.set(id, series);
      }
      series[minute] = row[3] as number;
    }
  before = read.expiry;
  const ends = Date.parse(`${read.expiry}T10:00:00Z`);
  for (const day of [...days.keys()].sort()) {
    const contracts = days.get(day) as Map<string, Float32Array>;
    const strikes = [...new Set([...contracts.keys()].map((id) => Number.parseInt(id, 10)))].sort(
      (a, b) => a - b,
    );
    if (strikes.length < 12) continue;
    const live = new OptionLive({ strikes, lot: LOT });
    const last = new Map<string, { price: number; at: number }>();
    let forward = Number.NaN;
    const midnight = Date.parse(`${day}T00:00:00+05:30`);
    for (let minute = 0; minute < DAY; minute++) {
      for (const [id, series] of contracts) {
        const price = series[minute] as number;
        if (!Number.isNaN(price)) last.set(id, { price, at: minute });
      }
      // The forward price from the strike nearest the last one known, by put-call parity.
      let found: number | undefined;
      for (const strike of strikes) {
        const [call, put] = [last.get(`${strike}CE`), last.get(`${strike}PE`)];
        if (!call || !put || minute - call.at > FRESH || minute - put.at > FRESH) continue;
        const guess = Number.isNaN(forward) ? (strikes[Math.floor(strikes.length / 2)] as number) : forward;
        if (found === undefined || Math.abs(strike - guess) < Math.abs(found - guess)) found = strike;
      }
      if (found === undefined) continue;
      const value = found + (last.get(`${found}CE`)?.price ?? 0) - (last.get(`${found}PE`)?.price ?? 0);
      // A first guess from the middle strike can be far off: the strike nearest the price it gives is used.
      const near = strikes.reduce((best, one) =>
        Math.abs(one - value) < Math.abs(best - value) ? one : best,
      );
      const [call, put] = [last.get(`${near}CE`), last.get(`${near}PE`)];
      forward = call && put ? near + call.price - put.price : value;
      const now = midnight + (OPEN + minute) * 60_000;
      const years = (ends - now) / (365 * 86_400_000);
      const at = strikes.indexOf(near);
      for (const strike of strikes.slice(Math.max(0, at - SPAN), at + SPAN + 1))
        for (const kind of ["CE", "PE"] as const) {
          const seen = last.get(`${strike}${kind}`);
          if (!seen) continue;
          const market = minute - seen.at <= FRESH;
          const iv = strike === near ? impliedVolatility(kind, seen.price, forward, strike, years) : null;
          live.market.optionTick(strike, kind, {
            price: seen.price,
            bid: market ? Math.max(0.05, seen.price - slip(seen.price)) : undefined,
            ask: market ? seen.price + slip(seen.price) : undefined,
            iv: iv ?? undefined,
          });
        }
      live.spot(forward, now);
    }
    live.endDay(midnight + (OPEN + DAY) * 60_000);
    sessions++;
    for (const trade of live.trades) trades.push({ ...trade, day });
  }
  if (sessions % 50 < 5)
    console.log(`  ${file.slice(0, 10)}: ${sessions} sessions, ${trades.length} trades so far`);
}

const allDays = [...new Set(trades.map((trade) => trade.day))].sort();
const middle = allDays[Math.floor(allDays.length / 2)] ?? "";
const lines = [
  `THE LIVE OPTION TACTICS ON THE PAST: ${NAME}, ${files.length} weekly expiries, ${sessions} sessions (${files[0]?.slice(0, 10)} to ${files.at(-1)?.slice(0, 10)}), one lot of ${LOT}.`,
  "Each minute's close less and plus half a spread (0.5% of the premium) as bid and ask; every order's charges; strikes 100 apart.",
  "",
  `  ${"tactic".padEnd(17)}${"trades".padStart(7)}${"won".padStart(6)}${"net".padStart(12)}${"a trade".padStart(9)}${"before costs".padStart(14)}${"worst".padStart(10)}${"deepest fall".padStart(14)}${"first half".padStart(12)}${"second half".padStart(12)}   left by`,
];
for (const tactic of [...OPTION_TACTICS.map((one) => one.id), "all"]) {
  const mine = trades.filter((trade) => tactic === "all" || trade.tactic === tactic);
  if (!mine.length) {
    lines.push(`  ${tactic.padEnd(17)}${"0".padStart(7)}`);
    continue;
  }
  const net = mine.reduce((sum, trade) => sum + trade.net, 0);
  let [total, peak, fall] = [0, 0, 0];
  for (const trade of [...mine].sort((a, b) => a.closedAt - b.closedAt)) {
    total += trade.net;
    peak = Math.max(peak, total);
    fall = Math.max(fall, peak - total);
  }
  const half = (later: boolean) =>
    mine.filter((trade) => trade.day >= middle === later).reduce((sum, trade) => sum + trade.net, 0);
  const left = new Map<string, number>();
  for (const trade of mine) left.set(trade.left, (left.get(trade.left) ?? 0) + 1);
  lines.push(
    `  ${tactic.padEnd(17)}${String(mine.length).padStart(7)}${`${Math.round((mine.filter((trade) => trade.net > 0).length / mine.length) * 100)}%`.padStart(6)}${rupees(net).padStart(12)}${rupees(net / mine.length).padStart(9)}${rupees(mine.reduce((sum, trade) => sum + trade.gross, 0)).padStart(14)}${rupees(Math.min(...mine.map((trade) => trade.net))).padStart(10)}${rupees(-fall).padStart(14)}${rupees(half(false)).padStart(12)}${rupees(half(true)).padStart(12)}   ${[...left].map(([why, count]) => `${why} ${count}`).join(", ")}`,
  );
}
lines.push("", `The halves split at ${middle}. Read in ${((Date.now() - started) / 1000).toFixed(0)}s.`);
const report = lines.join("\n");
console.log(`\n${report}`);
await fs.writeFile(join(dir, `report-tactics-${NAME}.txt`), `${report}\n`);
await fs.writeFile(join(dir, `trades-tactics-${NAME}.json`), JSON.stringify(trades));
