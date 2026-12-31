// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The options lab: thousands of option strategies on NIFTY's weekly expiries, each run minute by minute over the
 * real prices of the contracts (scripts/lab-options-data.ts reads them), after charges and the spread; then chosen
 * walk-forward, so that what is reported was never seen by the choice. bun scripts/lab-options.ts [NIFTY]
 */
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Upstox } from "../src/data/india/upstox.js";
import { optionCharges } from "../src/paper/charges.js";
import { luckOf } from "../src/swing/walk.js";

const NAME = process.argv[2] ?? "NIFTY";
const LOT = Number(process.argv[3] ?? 65);
const STEP = NAME === "SENSEX" ? 500 : 100;
/** What a broker blocks for one lot sold without cover, roughly. */
const MARGIN = 220_000;
const DAY = 375;
const OPEN = 555;
const dir = join(homedir(), ".cache", "ta-lab", "options");
const at = (hour: number, minute: number) => hour * 60 + minute - OPEN;
const slip = (price: number) => Math.max(0.05, price * 0.005);

// The data ---------------------------------------------------------------------------------------
type Series = { close: Float32Array; high: Float32Array; last: Int32Array };
type Expiry = {
  expiry: string;
  days: string[];
  contracts: Map<string, Series>;
  strikes: number[];
  forward: Float32Array;
  straddle: Float32Array;
};
const up = new Upstox({ home: join(homedir(), ".tauric", "tradingagents") });
const dailyFile = join(dir, NAME + "-daily.json");
let daily = await fs.readFile(dailyFile, "utf8").then(
  (text) => JSON.parse(text) as { day: string; open: number; high: number; low: number; close: number }[],
  () => undefined,
);
if (!daily) {
  const key = NAME === "SENSEX" ? "BSE_INDEX|SENSEX" : ((await up.keyOf(NAME)) as string);
  const read = await up.get<{ candles?: [string, number, number, number, number][] }>(
    "/v3/historical-candle/" +
      encodeURIComponent(key) +
      "/days/1/" +
      new Date().toISOString().slice(0, 10) +
      "/2023-06-01",
  );
  daily = (read.candles ?? [])
    .map(([at, open, high, low, close]) => ({ day: at.slice(0, 10), open, high, low, close }))
    .sort((a, b) => a.day.localeCompare(b.day));
  await fs.writeFile(dailyFile, JSON.stringify(daily));
}
const dayAt = new Map(daily.map((one, i) => [one.day, i]));
const dayName = (stamp: number) => new Date((stamp + 330) * 60_000).toISOString().slice(0, 10);

async function load(file: string): Promise<Expiry | undefined> {
  const read = JSON.parse(await fs.readFile(file, "utf8")) as {
    expiry: string;
    contracts: Record<string, number[][]>;
  };
  const seen = new Set<string>();
  for (const rows of Object.values(read.contracts))
    for (const row of rows) seen.add(dayName(row[0] as number));
  const days = [...seen].filter((day) => day <= read.expiry).sort();
  if (days.at(-1) !== read.expiry || days.length < 2) return undefined;
  const where = new Map(days.map((day, i) => [day, i]));
  const size = days.length * DAY;
  const contracts = new Map<string, Series>();
  for (const [id, rows] of Object.entries(read.contracts)) {
    const close = new Float32Array(size).fill(Number.NaN);
    const high = new Float32Array(size).fill(Number.NaN);
    const last = new Int32Array(size).fill(-1);
    for (const row of rows) {
      const stamp = row[0] as number;
      const d = where.get(dayName(stamp));
      const m = ((stamp + 330) % 1440) - OPEN;
      if (d === undefined || m < 0 || m >= DAY) continue;
      close[d * DAY + m] = row[3] as number;
      high[d * DAY + m] = row[1] as number;
    }
    let [price, when] = [Number.NaN, -1];
    for (let i = 0; i < size; i++) {
      if (!Number.isNaN(close[i] as number)) {
        price = close[i] as number;
        when = i;
      } else {
        close[i] = price;
        high[i] = price;
      }
      last[i] = when;
    }
    contracts.set(id, { close, high, last });
  }
  const strikes = [...new Set([...contracts.keys()].map((id) => Number.parseInt(id, 10)))].sort(
    (a, b) => a - b,
  );
  // The forward price each minute, from the call and the put of the strike nearest it (put-call parity).
  const forward = new Float32Array(size).fill(Number.NaN);
  const straddle = new Float32Array(size).fill(Number.NaN);
  const before = daily?.[(dayAt.get(days[0] as string) ?? 1) - 1]?.close ?? Number.NaN;
  let guess = before;
  for (let i = 0; i < size; i++) {
    let found: number | undefined;
    for (const strike of strikes) {
      const [call, put] = [contracts.get(strike + "CE")?.close[i], contracts.get(strike + "PE")?.close[i]];
      if (call === undefined || put === undefined || Number.isNaN(call) || Number.isNaN(put)) continue;
      if (found === undefined || Math.abs(strike - guess) < Math.abs(found - guess)) found = strike;
    }
    if (found === undefined) continue;
    const [call, put] = [
      (contracts.get(found + "CE") as Series).close[i] as number,
      (contracts.get(found + "PE") as Series).close[i] as number,
    ];
    guess = found + call - put;
    forward[i] = guess;
    const atm = Math.round(guess / STEP) * STEP;
    const [c, p] = [contracts.get(atm + "CE")?.close[i], contracts.get(atm + "PE")?.close[i]];
    if (c !== undefined && p !== undefined) straddle[i] = c + p;
  }
  return { expiry: read.expiry, days, contracts, strikes, forward, straddle };
}

const files = (await fs.readdir(join(dir, NAME))).filter((one) => /^\d{4}-\d\d-\d\d\.json$/.test(one)).sort();
const expiries: Expiry[] = [];
for (const file of files) {
  const one = await load(join(dir, NAME, file));
  if (one) expiries.push(one);
}
console.log(
  NAME + ": " + expiries.length + " expiries read, " + expiries[0]?.expiry + " to " + expiries.at(-1)?.expiry,
);

// What is known on each day before it trades ---------------------------------------------------------
function forecast(to: number): number {
  const moves: number[] = [];
  for (let i = Math.max(1, to - 250); i <= to; i++)
    moves.push(Math.log((daily?.[i]?.close as number) / (daily?.[i - 1]?.close as number)));
  let variance = moves.slice(0, 20).reduce((sum, one) => sum + one * one, 0) / 20;
  for (const move of moves.slice(20)) variance = 0.94 * variance + 0.06 * move * move;
  return Math.sqrt(variance * 252);
}
type Known = { up20: boolean; up1: boolean; narrow: boolean; gap: number; forecast: number };
const known = new Map<string, Known>();
daily.forEach((one, i) => {
  if (i < 60) return;
  const closes = (daily as NonNullable<typeof daily>).slice(i - 20, i).map((day) => day.close);
  const ranges = (daily as NonNullable<typeof daily>).slice(i - 7, i).map((day) => day.high - day.low);
  const [last, prior] = [daily?.[i - 1]?.close as number, daily?.[i - 2]?.close as number];
  known.set(one.day, {
    up20: last > closes.reduce((sum, close) => sum + close, 0) / closes.length,
    up1: last > prior,
    narrow: (ranges.at(-1) as number) <= Math.min(...ranges),
    gap: one.open / last - 1,
    forecast: forecast(i - 1),
  });
});

// One trade ----------------------------------------------------------------------------------------
type LegPlan = { sign: 1 | -1; kind: "CE" | "PE"; strike: number };
type Exits = { tp?: number; sl?: number; legStop?: number };
type Done = { pnl: number; risk: number };
function trade(
  x: Expiry,
  legs: readonly LegPlan[],
  i0: number,
  i1: number,
  exits: Exits,
  naked: boolean,
): Done | undefined {
  const series: Series[] = [];
  for (const leg of legs) {
    const one = x.contracts.get(leg.strike + leg.kind);
    if (!one || (one.last[i0] as number) < i0 - 10 || !((one.close[i0] as number) > 0)) return undefined;
    series.push(one);
  }
  const fills = legs.map((leg, j) => {
    const price = (series[j] as Series).close[i0] as number;
    return leg.sign > 0 ? price + slip(price) : Math.max(0.05, price - slip(price));
  });
  let charges = 0;
  let net = 0;
  legs.forEach((leg, j) => {
    net += leg.sign * (fills[j] as number);
    charges += optionCharges(leg.sign > 0 ? "BUY" : "SELL", (fills[j] as number) * LOT);
  });
  const basis = Math.abs(net);
  if (basis < 0.5) return undefined;
  const open = legs.map(() => true);
  let realised = 0;
  const leave = (j: number, price: number) => {
    const leg = legs[j] as LegPlan;
    // Leaving reverses the side: what was bought is sold a little lower, what was sold is bought a little higher.
    const got = leg.sign > 0 ? Math.max(0.05, price - slip(price)) : price + slip(price);
    realised += leg.sign * (got - (fills[j] as number));
    charges += optionCharges(leg.sign > 0 ? "SELL" : "BUY", got * LOT);
    open[j] = false;
  };
  if (exits.tp !== undefined || exits.sl !== undefined || exits.legStop !== undefined)
    for (let i = i0 + 1; i < i1; i++) {
      if (exits.legStop !== undefined)
        for (let j = 0; j < legs.length; j++) {
          if (!open[j] || (legs[j] as LegPlan).sign > 0) continue;
          const level = (fills[j] as number) * (1 + exits.legStop);
          if (((series[j] as Series).high[i] as number) >= level)
            leave(j, Math.max(level, Math.min((series[j] as Series).close[i] as number, level * 1.15)));
        }
      let mark = realised;
      let any = false;
      for (let j = 0; j < legs.length; j++)
        if (open[j]) {
          any = true;
          mark +=
            (legs[j] as LegPlan).sign * (((series[j] as Series).close[i] as number) - (fills[j] as number));
        }
      if (!any) break;
      if (
        (exits.tp !== undefined && mark >= exits.tp * basis) ||
        (exits.sl !== undefined && mark <= -exits.sl * basis)
      ) {
        for (let j = 0; j < legs.length; j++) if (open[j]) leave(j, (series[j] as Series).close[i] as number);
        break;
      }
    }
  for (let j = 0; j < legs.length; j++) if (open[j]) leave(j, (series[j] as Series).close[i1] as number);
  let risk: number;
  if (naked) risk = MARGIN;
  else if (net > 0) risk = net * LOT;
  else {
    // The widest gap between a sold strike and the bought one that covers it, less what was received.
    let width = 0;
    for (const kind of ["CE", "PE"] as const) {
      const sold = legs.filter((leg) => leg.kind === kind && leg.sign < 0).map((leg) => leg.strike);
      const bought = legs.filter((leg) => leg.kind === kind && leg.sign > 0).map((leg) => leg.strike);
      if (sold.length && bought.length)
        width = Math.max(width, Math.abs((sold[0] as number) - (bought[0] as number)));
    }
    risk = Math.max(1, (width - basis) * LOT);
  }
  return { pnl: realised * LOT - charges, risk };
}

// The strategies ----------------------------------------------------------------------------------
type Day = { x: Expiry; d: number; dte: number; day: string; known: Known };
const sessions: Day[] = [];
{
  let previous = "";
  for (const x of expiries) {
    x.days.forEach((day, d) => {
      const k = known.get(day);
      // Each session belongs to the expiry that comes next: those after the expiry before this one.
      if (k && day > previous) sessions.push({ x, d, dte: x.days.length - 1 - d, day, known: k });
    });
    previous = x.expiry;
  }
}
const allDays = sessions.map((one) => one.day);
console.log(allDays.length + " sessions, " + allDays[0] + " to " + allDays.at(-1));

const round = (value: number) => Math.round(value / STEP) * STEP;
/** Implied volatility a year from the at-the-money straddle (Brenner and Subrahmanyam), over the forecast. */
function richness(s: Day, i: number): number {
  const [forward, straddle] = [s.x.forward[i] as number, s.x.straddle[i] as number];
  // Time in sessions, as the forecast counts it: 252 a year.
  const left = (s.dte + (DAY - (i % DAY)) / DAY) / 252;
  const implied = straddle / (0.8 * forward * Math.sqrt(left));
  return implied / s.known.forecast;
}
type Filter = "all" | "rich" | "plain" | "cheap" | "narrow" | "gap";
const passes = (filter: Filter, s: Day, i: number) => {
  if (filter === "all") return true;
  if (filter === "narrow") return s.known.narrow;
  if (filter === "gap") return Math.abs(s.known.gap) > 0.004;
  const ratio = richness(s, i);
  return filter === "rich" ? ratio >= 1.2 : filter === "cheap" ? ratio < 1 : ratio < 1.2;
};
type Config = { family: string; name: string; run: (s: Day) => Done | undefined };
const configs: Config[] = [];
const text = (value: number | undefined) => (value === undefined ? "-" : String(value));
const clock = (m: number) =>
  String(Math.floor((m + OPEN) / 60)).padStart(2, "0") + ":" + String((m + OPEN) % 60).padStart(2, "0");
const CLOSE = at(15, 15);
/** Where a trade opened on session s ends: that day, or the expiry's day. */
const endOf = (s: Day, hold: "day" | "expiry") => (hold === "day" ? s.d : s.x.days.length - 1) * DAY + CLOSE;
const start = (s: Day, minute: number) => {
  const i = s.d * DAY + minute;
  const [forward, straddle] = [s.x.forward[i] as number, s.x.straddle[i] as number];
  return forward > 0 && straddle > 0 ? { i, forward, straddle, atm: round(forward) } : undefined;
};

// A: iron condors and butterflies (premium sold, loss limited).
for (const m of [0, 0.5, 1, 1.5])
  for (const w of [0.5, 1])
    for (const dte of [0, 1, 2, 3, 4])
      for (const minute of [at(9, 30), at(12, 0)])
        for (const hold of ["day", "expiry"] as const)
          for (const tp of [0.5, undefined])
            for (const sl of [1, 2, undefined])
              for (const filter of ["all", "rich", "plain"] as const) {
                if (dte === 0 && hold === "expiry") continue;
                configs.push({
                  family: "condor",
                  name:
                    "condor short " +
                    m +
                    "x wings +" +
                    w +
                    "x, " +
                    dte +
                    "d before, " +
                    clock(minute) +
                    ", hold " +
                    hold +
                    ", tp " +
                    text(tp) +
                    " sl " +
                    text(sl) +
                    ", " +
                    filter,
                  run: (s) => {
                    if (s.dte !== dte) return undefined;
                    const o = start(s, minute);
                    if (!o || !passes(filter, s, o.i)) return undefined;
                    const [near, far] = [round(m * o.straddle), Math.max(STEP, round(w * o.straddle))];
                    return trade(
                      s.x,
                      [
                        { sign: 1, kind: "PE", strike: o.atm - near - far },
                        { sign: 1, kind: "CE", strike: o.atm + near + far },
                        { sign: -1, kind: "PE", strike: o.atm - near },
                        { sign: -1, kind: "CE", strike: o.atm + near },
                      ],
                      o.i,
                      endOf(s, hold),
                      { ...(tp === undefined ? {} : { tp }), ...(sl === undefined ? {} : { sl }) },
                      false,
                    );
                  },
                });
              }

// B: the straddle or strangle sold for the day without cover, each leg with its own stop (needs margin).
for (const m of [0, 0.5, 1])
  for (const dte of [0, 1, 2, 3, 4])
    for (const minute of [at(9, 20), at(9, 45), at(11, 0)])
      for (const legStop of [0.25, 0.4, 0.6, undefined])
        for (const filter of ["all", "rich", "plain"] as const)
          configs.push({
            family: "naked",
            name:
              "sold " +
              (m ? "strangle " + m + "x" : "straddle") +
              " uncovered, " +
              dte +
              "d before, " +
              clock(minute) +
              ", leg stop " +
              text(legStop) +
              ", " +
              filter,
            run: (s) => {
              if (s.dte !== dte) return undefined;
              const o = start(s, minute);
              if (!o || !passes(filter, s, o.i)) return undefined;
              const near = round(m * o.straddle);
              return trade(
                s.x,
                [
                  { sign: -1, kind: "PE", strike: o.atm - near },
                  { sign: -1, kind: "CE", strike: o.atm + near },
                ],
                o.i,
                endOf(s, "day"),
                legStop === undefined ? {} : { legStop },
                true,
              );
            },
          });

// The direction of the day, by what was known when the trade is placed.
type Signal = "sma20" | "mom1" | "open30" | "orb15" | "orb30" | "orb60";
function direction(signal: Signal, s: Day): { up: boolean; minute: number } | undefined {
  if (signal === "sma20") return { up: s.known.up20, minute: at(9, 30) };
  if (signal === "mom1") return { up: s.known.up1, minute: at(9, 30) };
  const base = s.d * DAY;
  const forward = s.x.forward;
  if (signal === "open30") {
    const [a, b] = [forward[base + 1] as number, forward[base + 30] as number];
    return a > 0 && b > 0 ? { up: b > a, minute: 30 } : undefined;
  }
  const span = signal === "orb15" ? 15 : signal === "orb30" ? 30 : 60;
  let [high, low] = [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let m = 0; m < span; m++) {
    const price = forward[base + m] as number;
    if (!(price > 0)) continue;
    high = Math.max(high, price);
    low = Math.min(low, price);
  }
  if (!(high > low)) return undefined;
  for (let m = span; m < at(13, 0); m++) {
    const price = forward[base + m] as number;
    if (price > high) return { up: true, minute: m };
    if (price < low) return { up: false, minute: m };
  }
  return undefined;
}

// C: a spread sold on the side the market is not expected to go (bull put, bear call).
for (const signal of ["sma20", "mom1", "open30"] as const)
  for (const follow of [true, false])
    for (const m of [0, 0.5, 1])
      for (const w of [0.5, 1])
        for (const dte of [0, 1, 2, 3, 4])
          for (const hold of ["day", "expiry"] as const)
            for (const sl of [1, undefined])
              for (const tp of [0.5, undefined]) {
                if (dte === 0 && hold === "expiry") continue;
                configs.push({
                  family: "credit",
                  name:
                    "credit spread " +
                    (follow ? "with" : "against") +
                    " " +
                    signal +
                    ", short " +
                    m +
                    "x width " +
                    w +
                    "x, " +
                    dte +
                    "d before, hold " +
                    hold +
                    ", tp " +
                    text(tp) +
                    " sl " +
                    text(sl),
                  run: (s) => {
                    if (s.dte !== dte) return undefined;
                    const way = direction(signal, s);
                    if (!way) return undefined;
                    const o = start(s, way.minute);
                    if (!o) return undefined;
                    const rising = way.up === follow;
                    const [near, far] = [round(m * o.straddle), Math.max(STEP, round(w * o.straddle))];
                    const legs: LegPlan[] = rising
                      ? [
                          { sign: 1, kind: "PE", strike: o.atm - near - far },
                          { sign: -1, kind: "PE", strike: o.atm - near },
                        ]
                      : [
                          { sign: 1, kind: "CE", strike: o.atm + near + far },
                          { sign: -1, kind: "CE", strike: o.atm + near },
                        ];
                    return trade(
                      s.x,
                      legs,
                      o.i,
                      endOf(s, hold),
                      { ...(tp === undefined ? {} : { tp }), ...(sl === undefined ? {} : { sl }) },
                      false,
                    );
                  },
                });
              }

// D: options bought for a move in one direction: one option, or a spread that costs less.
for (const signal of ["sma20", "mom1", "open30", "orb15", "orb30", "orb60"] as const)
  for (const follow of [true, false])
    for (const spread of [false, true])
      for (const dte of [0, 1, 2, 3, 4])
        for (const sl of [0.3, 0.5, undefined])
          for (const tp of [0.5, 1, undefined])
            configs.push({
              family: "debit",
              name:
                (spread ? "debit spread " : "option bought ") +
                (follow ? "with" : "against") +
                " " +
                signal +
                ", " +
                dte +
                "d before, tp " +
                text(tp) +
                " sl " +
                text(sl),
              run: (s) => {
                if (s.dte !== dte) return undefined;
                const way = direction(signal, s);
                if (!way) return undefined;
                const o = start(s, way.minute);
                if (!o) return undefined;
                const rising = way.up === follow;
                const kind = rising ? "CE" : "PE";
                const legs: LegPlan[] = [{ sign: 1, kind, strike: o.atm }];
                if (spread)
                  legs.push({
                    sign: -1,
                    kind,
                    strike: o.atm + (rising ? 1 : -1) * Math.max(STEP, round(o.straddle)),
                  });
                return trade(
                  s.x,
                  legs,
                  o.i,
                  endOf(s, "day"),
                  { ...(tp === undefined ? {} : { tp }), ...(sl === undefined ? {} : { sl }) },
                  false,
                );
              },
            });

// E: both sides bought for a large move either way.
for (const m of [0, 1])
  for (const dte of [0, 1, 2, 3, 4])
    for (const hold of ["day", "expiry"] as const)
      for (const tp of [0.3, 0.6, undefined])
        for (const sl of [0.25, undefined])
          for (const filter of ["all", "cheap", "narrow", "gap"] as const) {
            if (dte === 0 && hold === "expiry") continue;
            configs.push({
              family: "longvol",
              name:
                (m ? "strangle" : "straddle") +
                " bought, " +
                dte +
                "d before, hold " +
                hold +
                ", tp " +
                text(tp) +
                " sl " +
                text(sl) +
                ", " +
                filter,
              run: (s) => {
                if (s.dte !== dte) return undefined;
                const o = start(s, at(9, 20));
                if (!o || !passes(filter, s, o.i)) return undefined;
                const near = round(m * o.straddle);
                return trade(
                  s.x,
                  [
                    { sign: 1, kind: "PE", strike: o.atm - near },
                    { sign: 1, kind: "CE", strike: o.atm + near },
                  ],
                  o.i,
                  endOf(s, hold),
                  { ...(tp === undefined ? {} : { tp }), ...(sl === undefined ? {} : { sl }) },
                  false,
                );
              },
            });
          }

// Every configuration over every session ------------------------------------------------------------
console.log(configs.length + " configurations");
const size = allDays.length;
const began = Date.now();
type Run = { pnl: Float64Array; risk: Float64Array };
const runs: Run[] = configs.map((config, k) => {
  if (k % 500 === 0) console.log("  " + k + " done, " + Math.round((Date.now() - began) / 1000) + "s");
  const pnl = new Float64Array(size);
  const risk = new Float64Array(size);
  sessions.forEach((s, i) => {
    const done = config.run(s);
    if (!done) return;
    pnl[i] = done.pnl;
    risk[i] = done.risk;
  });
  return { pnl, risk };
});

/**
 * `t` is how sure the gain a trade is; `wary` is the same with one more trade added that loses all that was at risk.
 * Selling premium can win thirty times running before the loss that takes it all back; the choice is made by `wary`,
 * so that a configuration is not chosen for a loss it has merely not met yet.
 */
type Stats = {
  trades: number;
  total: number;
  won: number;
  worst: number;
  deepest: number;
  risk: number;
  sharpe: number;
  t: number;
  wary: number;
  onRisk: number;
};
function statsOf(run: Run, a: number, b: number): Stats {
  let [trades, total, won, worst, risk, high, level, deepest, sum, squares, rSum, rSquares] = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ];
  for (let i = a; i < b; i++) {
    const pnl = run.pnl[i] as number;
    sum += pnl;
    squares += pnl * pnl;
    level += pnl;
    high = Math.max(high, level);
    deepest = Math.min(deepest, level - high);
    if (!(run.risk[i] as number)) continue;
    trades++;
    total += pnl;
    if (pnl > 0) won++;
    worst = Math.min(worst, pnl);
    risk += run.risk[i] as number;
    const r = pnl / (run.risk[i] as number);
    rSum += r;
    rSquares += r * r;
  }
  const n = b - a;
  const spread = Math.sqrt(Math.max(0, squares / n - (sum / n) ** 2));
  const rSpread = trades > 1 ? Math.sqrt(Math.max(0, rSquares / trades - (rSum / trades) ** 2)) : 0;
  return {
    trades,
    total,
    won,
    worst,
    deepest,
    risk: trades ? risk / trades : 0,
    sharpe: spread ? (sum / n / spread) * Math.sqrt(252) : 0,
    t: rSpread ? (rSum / trades / rSpread) * Math.sqrt(trades) : 0,
    wary: trades
      ? ((rSum - 1) /
          (trades + 1) /
          Math.sqrt(Math.max(1e-9, (rSquares + 1) / (trades + 1) - ((rSum - 1) / (trades + 1)) ** 2))) *
        Math.sqrt(trades + 1)
      : 0,
    onRisk: trades ? rSum / trades : 0,
  };
}

// Walk-forward: every quarter after the first year is traded with what the time before it chose.
const quarterOf = (day: string) =>
  day.slice(0, 4) + "Q" + (Math.floor((Number(day.slice(5, 7)) - 1) / 3) + 1);
const quarters = [...new Set(allDays.map(quarterOf))];
const spanOf = (quarter: string) =>
  [
    allDays.findIndex((day) => quarterOf(day) === quarter),
    allDays.findLastIndex((day) => quarterOf(day) === quarter) + 1,
  ] as const;
const firstOut = quarters.findIndex(
  (quarter) => (spanOf(quarter)[0] as number) >= Number(process.env.LAB_FIRST ?? 240),
);
if (firstOut < 0)
  throw new Error("too few sessions for a walk-forward: a year is needed before the first quarter traded");
const families = [...new Set(configs.map((one) => one.family))];
const TOP = 20;
/** Each quarter traded with the best of the time before it, among the configurations `allowed`. */
function walk(allowed: (config: Config) => boolean) {
  const [best, top] = [new Float64Array(size), new Float64Array(size)];
  const chosen: string[] = [];
  for (const quarter of quarters.slice(firstOut)) {
    const [a, b] = spanOf(quarter);
    const ranked = runs
      .map((run, k) => ({ k, s: statsOf(run, 0, a) }))
      .filter((one) => one.s.trades >= 25 && allowed(configs[one.k] as Config))
      .sort((x, y) => y.s.wary - x.s.wary);
    const first = ranked[0];
    if (!first) continue;
    const few = ranked.slice(0, TOP);
    for (let i = a; i < b; i++) {
      best[i] = (runs[first.k] as Run).pnl[i] as number;
      top[i] = few.reduce((sum, one) => sum + ((runs[one.k] as Run).pnl[i] as number), 0) / few.length;
    }
    chosen.push(
      quarter +
        ": " +
        (configs[first.k] as Config).name +
        " (t " +
        first.s.t.toFixed(2) +
        ", wary " +
        first.s.wary.toFixed(2) +
        " before)",
    );
  }
  return { best, top, chosen };
}
const walked = {
  all: walk(() => true),
  covered: walk((config) => config.family !== "naked"),
  family: new Map(families.map((family) => [family, walk((config) => config.family === family)])),
};
const choices = walked.covered.chosen;
const [out] = spanOf(quarters[firstOut] as string);

// Does the past tell the future at all? The rank of each configuration before the split against after it.
const half = statsAll(0, out);
const later = statsAll(out, size);
function statsAll(a: number, b: number) {
  return runs.map((run) => statsOf(run, a, b));
}
const eligible = runs
  .map((_, k) => k)
  .filter((k) => (half[k] as Stats).trades >= 25 && (later[k] as Stats).trades >= 15);
const ranks = (values: number[]) => {
  const order = values.map((value, i) => ({ value, i })).sort((x, y) => x.value - y.value);
  const rank = new Array<number>(values.length);
  order.forEach((one, r) => {
    rank[one.i] = r;
  });
  return rank;
};
const [ra, rb] = [
  ranks(eligible.map((k) => (half[k] as Stats).wary)),
  ranks(eligible.map((k) => (later[k] as Stats).t)),
];
const meanRank = (eligible.length - 1) / 2;
let [cov, va, vb] = [0, 0, 0];
eligible.forEach((_, i) => {
  cov += ((ra[i] as number) - meanRank) * ((rb[i] as number) - meanRank);
  va += ((ra[i] as number) - meanRank) ** 2;
  vb += ((rb[i] as number) - meanRank) ** 2;
});
const rankTie = cov / Math.sqrt(va * vb);

// The report ---------------------------------------------------------------------------------------
const rupees = (value: number) =>
  (value < 0 ? "-" : "+") + "Rs " + Math.round(Math.abs(value)).toLocaleString("en-IN");
const lines: string[] = [];
const say = (line = "") => lines.push(line);
const whole = runs.map((run) => statsOf(run, 0, size));
const sharpes = whole.filter((one) => one.trades >= 25).map((one) => one.sharpe);
const luck = (pnl: Float64Array, a: number, capital: number) => {
  const curve = [capital];
  for (let i = a; i < size; i++) curve.push((curve.at(-1) as number) + (pnl[i] as number));
  return luckOf(curve, sharpes);
};
const row = (name: string, s: Stats, extra = "", onRisk = true) =>
  "  " +
  name.padEnd(46) +
  String(s.trades).padStart(5) +
  " " +
  rupees(s.total).padStart(14) +
  " " +
  (s.trades ? Math.round((100 * s.won) / s.trades) + "%" : "-").padStart(5) +
  " " +
  rupees(s.worst).padStart(12) +
  " " +
  rupees(s.deepest).padStart(13) +
  " " +
  s.sharpe.toFixed(2).padStart(6) +
  " " +
  (onRisk ? (s.onRisk * 100).toFixed(1) + "%" : "-").padStart(7) +
  extra;
const header =
  "  " +
  "".padEnd(46) +
  "trades" +
  "         total" +
  "   won" +
  "  worst trade" +
  "  deepest fall" +
  " Sharpe" +
  " a trade on risk";
say(
  "OPTIONS LAB: " +
    configs.length +
    " configurations on " +
    NAME +
    " weekly options, minute by minute, one lot of " +
    LOT +
    ", after charges and the spread.",
);
say(
  "Whole period " +
    allDays[0] +
    " to " +
    allDays.at(-1) +
    " (" +
    size +
    " sessions, " +
    expiries.length +
    " expiries). Out of sample from " +
    allDays[out] +
    ": each quarter is traded with what all the time before it chose.",
);
say();
say("Out of sample (never seen by the choice):");
say(header);
const asRun = (pnl: Float64Array): Run => ({ pnl, risk: pnl.map((one) => (one ? 1 : 0)) });
const walkRow = (name: string, pnl: Float64Array) =>
  say(
    row(
      name,
      statsOf(asRun(pnl), out, size),
      "  not luck " +
        pct(luck(pnl, out, 300_000)?.real) +
        ", after " +
        configs.length +
        " tries " +
        pct(luck(pnl, out, 300_000)?.deflated),
      false,
    ),
  );
walkRow("loss limited: the best configuration", walked.covered.best);
walkRow("loss limited: the " + TOP + " best, a lot of each /" + TOP, walked.covered.top);
walkRow("with uncovered selling: the best", walked.all.best);
walkRow("with uncovered selling: the " + TOP + " best /" + TOP, walked.all.top);
for (const family of families) {
  walkRow("family " + family + ": its best", (walked.family.get(family) as ReturnType<typeof walk>).best);
  walkRow(
    "family " + family + ": its " + TOP + " best /" + TOP,
    (walked.family.get(family) as ReturnType<typeof walk>).top,
  );
}
function pct(value: number | null | undefined) {
  return value === null || value === undefined ? "-" : Math.round(value * 100) + "%";
}
say();
say("What was chosen for each quarter (loss limited):");
for (const choice of choices) say("  " + choice);
say();
say(
  "Does the past tell the future? Rank of " +
    eligible.length +
    " configurations before " +
    allDays[out] +
    " against after: correlation " +
    rankTie.toFixed(2) +
    " (0 = none, 1 = perfect).",
);
say(
  "Of all configurations with 25 trades or more: " +
    whole.filter((one) => one.trades >= 25 && one.total > 0).length +
    " of " +
    sharpes.length +
    " made money over the whole period.",
);
say();
say(
  "Each family, all its configurations together (whole period; the average configuration, and how many made money):",
);
for (const family of families) {
  const of = whole.filter((one, k) => (configs[k] as Config).family === family && one.trades >= 25);
  const mean = of.reduce((sum, one) => sum + one.total, 0) / of.length;
  const laterOf = later.filter(
    (_, k) => (configs[k] as Config).family === family && (whole[k] as Stats).trades >= 25,
  );
  say(
    "  " +
      family.padEnd(10) +
      String(of.length).padStart(5) +
      " configurations, average " +
      rupees(mean).padStart(13) +
      ", " +
      of.filter((one) => one.total > 0).length +
      " made money; out-of-sample part: average " +
      rupees(laterOf.reduce((sum, one) => sum + one.total, 0) / laterOf.length) +
      ", " +
      laterOf.filter((one) => one.total > 0).length +
      " made money",
  );
}
say();
say("What each choice is worth (the average of all configurations with it, whole period, rupees a trade):");
const worth = (label: string, pick: (name: string) => boolean) => {
  const of = whole.filter((one, k) => one.trades >= 25 && pick((configs[k] as Config).name));
  if (!of.length) return;
  const perTrade = of.reduce((sum, one) => sum + one.total / one.trades, 0) / of.length;
  const onRisk = of.reduce((sum, one) => sum + one.onRisk, 0) / of.length;
  say(
    "  " +
      label.padEnd(34) +
      String(of.length).padStart(5) +
      " configs  " +
      rupees(perTrade).padStart(10) +
      " a trade  " +
      (onRisk * 100).toFixed(2).padStart(6) +
      "% on risk  " +
      Math.round((100 * of.filter((one) => one.total > 0).length) / of.length) +
      "% made money",
  );
};
for (const dte of [0, 1, 2, 3, 4])
  worth("opened " + dte + " sessions before expiry", (name) => name.includes(", " + dte + "d before"));
for (const word of [
  "hold day",
  "hold expiry",
  "tp 0.5",
  "tp -",
  "sl 1",
  "sl 2",
  "sl -",
  ", all",
  ", rich",
  ", plain",
  ", cheap",
  ", narrow",
  ", gap",
  "with sma20",
  "against sma20",
  "with mom1",
  "against mom1",
  "with open30",
  "against open30",
  "with orb15",
  "against orb15",
  "with orb30",
  "against orb30",
  "with orb60",
  "against orb60",
  "leg stop 0.25",
  "leg stop 0.4",
  "leg stop 0.6",
  "leg stop -",
  "condor short 0x",
  "condor short 0.5x",
  "condor short 1x",
  "condor short 1.5x",
  "sold straddle",
  "sold strangle",
  "option bought",
  "debit spread",
  "straddle bought",
  "strangle bought",
])
  worth(word, (name) => name.includes(word) && (word.startsWith(",") ? name.endsWith(word) : true));
say();
say(
  "For reference only, the 25 that look best over the whole period WITH hindsight (the best of " +
    configs.length +
    ": not a result), and how each did before and after " +
    allDays[out] +
    ":",
);
say(header + "   before / after");
const best = whole
  .map((s, k) => ({ s, k }))
  .filter((one) => one.s.trades >= 40)
  .sort((x, y) => y.s.wary - x.s.wary)
  .slice(0, 25);
for (const { s, k } of best)
  say(
    row(
      (configs[k] as Config).name.slice(0, 46),
      s,
      "  " + rupees((half[k] as Stats).total) + " / " + rupees((later[k] as Stats).total),
    ) +
      "\n      " +
      (configs[k] as Config).name,
  );
say();
say("The 15 that did best BEFORE " + allDays[out] + " and what they then did after it:");
const early = half
  .map((s, k) => ({ s, k }))
  .filter((one) => one.s.trades >= 25)
  .sort((x, y) => y.s.wary - x.s.wary)
  .slice(0, 15);
for (const { s, k } of early)
  say(
    "  " +
      (configs[k] as Config).name +
      "\n      before " +
      rupees(s.total) +
      " in " +
      s.trades +
      " trades (wary t " +
      s.wary.toFixed(2) +
      "); after " +
      rupees((later[k] as Stats).total) +
      " in " +
      (later[k] as Stats).trades +
      " trades",
  );
await fs.writeFile(join(dir, "report-" + NAME + ".txt"), lines.join("\n"));
await fs.writeFile(
  join(dir, "results-" + NAME + ".json"),
  JSON.stringify(
    configs.map((config, k) => ({
      family: config.family,
      name: config.name,
      whole: whole[k],
      before: half[k],
      after: later[k],
    })),
  ),
);
console.log(lines.join("\n"));
