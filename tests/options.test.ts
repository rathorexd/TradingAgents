// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import {
  boundsOf,
  breakevensOf,
  chanceOfGain,
  forwardOf,
  greeksOf,
  impliedVolatility,
  normal,
  priceOf,
} from "../src/compute/options.js";
import { contractKey, contractOf, expiryDay, underlyingName } from "../src/contracts/option.js";
import { chanceOfSkill, choose, regimeOf } from "../src/options/auto.js";
import { managedOf, openable, type Scanned } from "../src/options/desk.js";
import { liveText, OptionLive, worstOf } from "../src/options/live.js";
import { near, OptionTape, optionFrame } from "../src/options/screen.js";
import { forecastVolatility, realisedVolatility, vrpLines, vrpStudy } from "../src/options/vrp.js";
import type { View } from "../src/paper/broker.js";
import { marginOf } from "../src/paper/margin.js";

test("contracts are read and written one way", () => {
  const contract = contractOf("nifty 29dec26 25500 ce");
  expect(contract).toEqual({ underlying: "NIFTY", expiry: "2026-12-29", strike: 25500, kind: "CE" });
  expect(contractKey(contract as NonNullable<typeof contract>)).toBe("NFO:NIFTY-29DEC26-25500-CE");
  expect(contractOf("NFO:M&M-25JAN27-3200-PE")?.underlying).toBe("M&M");
  expect(contractOf("RELIANCE")).toBeUndefined();
  expect(expiryDay("29-Dec-2026")).toBe("2026-12-29");
  expect(underlyingName("series:in.equity_index.nifty_bank")).toBe("BANKNIFTY");
});

test("prices, implied volatility and Greeks agree with one another", () => {
  expect(normal(0)).toBeCloseTo(0.5, 6);
  expect(normal(1.96)).toBeCloseTo(0.975, 4);
  const [forward, strike, years, volatility] = [25_500, 25_500, 30 / 365, 0.12];
  const call = priceOf("CE", forward, strike, years, volatility);
  const put = priceOf("PE", forward, strike, years, volatility);
  // At the forward a call and a put cost the same: about 0.4 x forward x volatility x root of time.
  expect(call).toBeCloseTo(put, 6);
  const rough = 0.3989 * forward * volatility * Math.sqrt(years) * Math.exp(-0.06 * years);
  expect(Math.abs(call / rough - 1)).toBeLessThan(0.001);
  expect(impliedVolatility("CE", call, forward, strike, years)).toBeCloseTo(volatility, 5);
  expect(
    impliedVolatility("PE", priceOf("PE", forward, 25_000, years, 0.2), forward, 25_000, years),
  ).toBeCloseTo(0.2, 5);
  expect(impliedVolatility("CE", 0.01, forward, 20_000, years)).toBeNull();
  expect(forwardOf(strike, call + 40, put, 0)).toBe(strike + 40);
  const greeks = greeksOf("CE", forward, strike, years, volatility);
  const bump = priceOf("CE", forward + 1, strike, years, volatility) - call;
  expect(greeks.delta).toBeCloseTo(bump, 2);
  expect(greeks.theta).toBeLessThan(0);
  expect(greeks.vega).toBeCloseTo(priceOf("CE", forward, strike, years, volatility + 0.01) - call, 1);
});

test("what a position can make and lose at expiry", () => {
  const spread = [
    { kind: "CE" as const, strike: 25_500, quantity: 65 },
    { kind: "CE" as const, strike: 25_700, quantity: -65 },
  ];
  expect(boundsOf(spread)).toEqual({ least: 0, most: 13_000 });
  expect(breakevensOf(spread, 80 * 65)).toEqual([25_580]);
  expect(boundsOf([{ kind: "CE", strike: 25_500, quantity: -65 }]).least).toBe(Number.NEGATIVE_INFINITY);
  expect(boundsOf([{ kind: "PE", strike: 25_500, quantity: -65 }]).least).toBe(-25_500 * 65);
  // A straddle bought gains beyond either breakeven.
  const straddle = [
    { kind: "CE" as const, strike: 25_500, quantity: 1 },
    { kind: "PE" as const, strike: 25_500, quantity: 1 },
  ];
  expect(breakevensOf(straddle, 300)).toEqual([25_200, 25_800]);
  const chance = chanceOfGain(straddle, 300, 25_500, 7 / 365, 0.1);
  expect(chance).toBeGreaterThan(0.3);
  expect(chance).toBeLessThan(0.5);
  expect(chanceOfGain(spread, 80 * 65, 25_500, 7 / 365, 0.1)).toBeLessThan(0.5);
});

test("the cash set aside is the most the options sold can lose", () => {
  const key = (strike: number, kind: string, expiry = "29DEC26") => `NFO:NIFTY-${expiry}-${strike}-${kind}`;
  expect(marginOf([{ key: key(25_500, "CE"), quantity: 65 }])).toBe(0);
  expect(marginOf([{ key: key(25_500, "CE"), quantity: -65 }])).toBe(Number.POSITIVE_INFINITY);
  expect(marginOf([{ key: key(25_000, "PE"), quantity: -65 }])).toBe(25_000 * 65);
  const condor = [
    { key: key(25_000, "PE"), quantity: -65 },
    { key: key(24_800, "PE"), quantity: 65 },
    { key: key(26_000, "CE"), quantity: -65 },
    { key: key(26_200, "CE"), quantity: 65 },
  ];
  expect(marginOf(condor)).toBe(200 * 65);
  // A call that expires before the one it should cover does not cover it.
  expect(
    marginOf([
      { key: key(25_500, "CE", "05JAN27"), quantity: -65 },
      { key: key(25_700, "CE"), quantity: 65 },
    ]),
  ).toBe(Number.POSITIVE_INFINITY);
  // Shares are no part of it, and another underlying's call covers nothing.
  expect(marginOf([{ key: "XNSE:RELIANCE", quantity: 100 }])).toBe(0);
});

test("the strategy is chosen by the trend and by what options cost against the market's real moves", () => {
  // A steady rise of 0.2% a day: realised volatility near nothing, so any straddle is dear.
  const rising = Array.from({ length: 80 }, (_, i) => 100 * 1.002 ** i);
  const up = regimeOf(rising, 3, 7);
  expect(up.trend).toBe("up");
  expect(up.options).toBe("dear");
  expect(choose(up).strategy.id).toBe("bull-put-spread");
  expect(choose({ ...up, options: "cheap" }).strategy.id).toBe("bull-call-spread");
  expect(choose({ ...up, trend: "down" }).strategy.id).toBe("bear-call-spread");
  expect(choose({ ...up, trend: "flat" }).strategy.id).toBe("iron-condor");
  expect(choose({ ...up, trend: "flat", options: "fair" }).strategy.id).toBe("wide-condor");
  expect(choose({ ...up, trend: "flat", options: "cheap" }).strategy.id).toBe("long-straddle");
  expect(regimeOf(rising, null, 7).options).toBe("unknown");
});

test("the chance of skill is the probabilistic Sharpe ratio", () => {
  // The value quantdesk's risk.probabilistic_sharpe gives for the same returns.
  const skill = chanceOfSkill([0.1, -0.05, 0.2, 0.03, -0.1, 0.07, 0.01, 0.15, -0.02]);
  expect(skill?.chance).toBeCloseTo(0.9012657, 4);
  expect(chanceOfSkill([0.1, 0.2])).toBeNull();
});

test("an option position is due to close at half its most gain or half its most loss", () => {
  // A bull put spread of 65: sold the 25700 put at 60, bought the 25300 put at 20: ₹2,600 received, ₹23,400 at risk.
  const view = (sold: number, bought: number | null) =>
    ({
      holdings: [
        {
          key: "NFO:NIFTY-05JAN27-25700-PE",
          name: "",
          quantity: -65,
          average: 60,
          price: sold,
          value: 0,
          gain: 0,
          lot: 65,
        },
        {
          key: "NFO:NIFTY-05JAN27-25300-PE",
          name: "",
          quantity: 65,
          average: 20,
          price: bought,
          value: 0,
          gain: 0,
          lot: 65,
        },
        {
          key: "XNSE:RELIANCE",
          name: "",
          quantity: 10,
          average: 1200,
          price: 1300,
          value: 13000,
          gain: 1000,
        },
      ],
    }) as unknown as View;
  const [steady] = managedOf(view(55, 18));
  expect(steady).toMatchObject({
    underlying: "NIFTY",
    expiry: "2027-01-05",
    target: 1300,
    stop: -11700,
    due: null,
  });
  expect(steady?.gain).toBeCloseTo(195, 6);
  expect(managedOf(view(35, 15))[0]?.due).toBe("target");
  expect(managedOf(view(300, 60))[0]?.due).toBe("stop");
  expect(managedOf(view(55, null))).toEqual([]);
});

test("the watcher opens only tradable picks within its budget whose options are clearly dear or cheap", () => {
  const one = (underlying: string, options: string, implied: number, mostLoss: number, problem?: string) =>
    ({
      underlying,
      pick: {
        why: "",
        regime: { trend: "flat", options, realised: 0.2, implied },
        plan: { underlying, mostLoss, charges: 100, mostGain: 5000, ...(problem ? { problem } : {}) },
      },
    }) as unknown as Scanned;
  const found = [
    one("FAIR", "fair", 0.21, 5000),
    one("DEAR", "dear", 0.3, 5000),
    one("DEARER", "dear", 0.4, 5000),
    one("CHEAP", "cheap", 0.1, 5000),
    one("BIG", "dear", 0.5, 20000),
    one("HELD", "dear", 0.5, 5000),
    one("UNQUOTED", "dear", 0.5, 5000, "no one offers the 1134 CE now"),
    { underlying: "FAILED", failed: "no chain" },
  ];
  const picks = openable(found, new Set(["HELD"]), 15000);
  expect(picks.map((pick) => pick.plan.underlying)).toEqual(["DEARER", "CHEAP", "DEAR"]);
});

test("the premium study: a quiet market keeps the butterfly's premium, and a forecast follows the newest moves", async () => {
  // Moves of 1% a day, up and down by turns: 15.9% a year.
  const calm = Array.from({ length: 300 }, (_, i) => 100 * (i % 2 ? 1.01 : 1));
  expect(realisedVolatility(calm)).toBeCloseTo(Math.log(1.01) * Math.sqrt(252), 6);
  expect(forecastVolatility(calm)).toBeCloseTo(Math.log(1.01) * Math.sqrt(252), 3);
  const wild = [...calm.slice(0, 280), ...Array.from({ length: 20 }, (_, i) => 100 * (i % 2 ? 1.04 : 1))];
  expect(forecastVolatility(wild)).toBeGreaterThan((forecastVolatility(calm) as number) * 2);
  expect(forecastVolatility(calm.slice(0, 30))).toBeNull();

  // NIFTY flat at 25000 for 120 sessions; the expiry a week after the entry; the money's options at 150 each.
  const days = Array.from({ length: 120 }, (_, i) =>
    new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
  );
  const closes = new Map(days.map((date, i) => [date, 25000 + (i % 2 ? 40 : -40)]));
  const expiry = days[110] as string;
  const entered = days[103] as string;
  const study = await vrpStudy("NIFTY", [expiry], 7, closes, async (contract) =>
    days.slice(103, 111).map((date, i) => ({
      date,
      // At the money they decay to nothing; the wings stay at 5 and end worthless.
      close: contract.strike === 25000 ? (date === expiry ? 0.05 : 150 - i * 20) : 5,
      settle: 25000,
      underlying: 25000,
      lot: 65,
    })),
  );
  const [week] = study.weeks;
  expect(week?.entered).toBe(entered);
  expect(week?.credit).toBeGreaterThan(18000);
  expect(week?.mostLoss).toBeCloseTo(800 * 65 - (week?.credit ?? 0), 6);
  expect(week?.held).toBeGreaterThan(17500);
  expect(week?.how).toBe("target");
  expect(week?.managed).toBeLessThan(week?.held ?? 0);
  expect(week?.implied).toBeGreaterThan(week?.after ?? 9);
  expect(vrpLines(study.weeks)[0]).toMatchObject({ trades: 1, won: 1 });
});

test("the options screen: a spread's gain from its legs' last prices, its closing levels, and the chain around the money", () => {
  const now = Date.parse("2026-12-30T08:00:00Z");
  const tape = new OptionTape();
  tape.add("NIFTY", { price: 25068, close: 25275 }, now);
  // Bought the 25000 put at 100 and sold the 25100 put at 150, 65 units each: 50 taken in.
  tape.add("NFO:NIFTY-05JAN27-25000-PE", { price: 110, bid: 109.5, ask: 110.5, iv: 0.127, delta: -0.4 }, now);
  tape.add("NFO:NIFTY-05JAN27-25100-PE", { price: 150, delta: -0.5 }, now);
  tape.add("NFO:NIFTY-05JAN27-25100-PE", { price: 155 }, now);
  expect(tape.marks.get("NFO:NIFTY-05JAN27-25100-PE")).toMatchObject({ price: 155, way: 1, delta: -0.5 });
  expect(near([24900, 25000, 25100, 25200, 25300], 25068, 3)).toEqual([25000, 25100, 25200]);
  const leg = (strike: number, quantity: number, average: number) => ({
    key: `NFO:NIFTY-05JAN27-${strike}-PE`,
    contract: { underlying: "NIFTY", expiry: "2027-01-05", strike, kind: "PE" as const },
    quantity,
    average,
  });
  const lines = optionFrame({
    now,
    tape,
    groups: [
      {
        underlying: "NIFTY",
        expiry: "2027-01-05",
        legs: [leg(25000, 65, 100), leg(25100, -65, 150)],
        target: 1625,
        stop: -1625,
      },
    ],
    chain: { underlying: "NIFTY", expiry: "2027-01-05", strikes: [24900, 25000, 25100, 25200] },
    strikes: 2,
    connections: 1,
    following: true,
    rows: 60,
    columns: 220,
    colour: false,
  });
  // (110 - 100) x 65 on the put bought, (155 - 150) x -65 on the one sold: +650 - 325.
  const head = lines.find((line) => line.startsWith("NIFTY 05JAN27")) ?? "";
  expect(head).toContain("now +₹325");
  expect(head).toContain("closed by the watcher at +₹1,625 or -₹1,625 (20% of the way to its target)");
  expect(head).toContain("delta +7 shares");
  expect(lines.find((line) => line.includes("BOUGHT 25000 put"))).toMatch(
    /65\s+100\.00\s+110\.00\s+109\.50\s+110\.50\s+12\.7%\s+-0\.40\s+\+₹650/,
  );
  expect(lines.find((line) => line.startsWith("CHAIN"))).toContain("6 days to expiry");
  const chain = lines
    .slice(lines.findIndex((line) => line.startsWith("CHAIN")) + 2)
    .filter((line) => /^\s+-|\d/.test(line));
  expect(chain.filter((line) => / 25[01]00 /.test(line)).length).toBe(2);
  expect(lines.some((line) => line.includes(" 24900 "))).toBe(false);
});

test("a live option tactic buys at the ask and sells at the bid, closes at its gain, and refuses a call sold alone", () => {
  expect(worstOf([{ strike: 100, kind: "CE", side: -1, entry: 5 }])).toBe(Number.POSITIVE_INFINITY);
  expect(
    worstOf([
      { strike: 100, kind: "CE", side: 1, entry: 5 },
      { strike: 110, kind: "CE", side: -1, entry: 2 },
    ]),
  ).toBeCloseTo(3);
  const said: string[] = [];
  const live = new OptionLive({
    strikes: [24900, 24950, 25000, 25050, 25100],
    lot: 65,
    say: (line) => said.push(line),
  });
  const at = (clock: string) => Date.parse(`2026-12-31T${clock}+05:30`);
  const quote = (strike: number, kind: "CE" | "PE", bid: number, ask: number, now: number) =>
    live.option(strike, kind, { price: (bid + ask) / 2, bid, ask, iv: 0.12 }, now);
  // A quiet twenty minutes at 25,000, then a rise of 0.3% within five.
  for (let minute = 0; minute < 20; minute++)
    live.spot(24950, at(`10:${String(minute).padStart(2, "0")}:00`));
  quote(25000, "CE", 99.8, 100, at("10:19:30"));
  quote(25100, "CE", 60, 60.2, at("10:19:31"));
  for (const [second, price] of [
    [0, 24970],
    [20, 24990],
    [40, 25005],
  ] as const)
    live.spot(price, at(`10:20:${String(second).padStart(2, "0")}`));
  const position = live.open.get("momentum-debit");
  expect(position?.legs.map((leg) => [leg.side, leg.strike, leg.entry])).toEqual([
    [1, 25000, 100],
    [-1, 25100, 60],
  ]);
  expect(position?.basis).toBeCloseTo(40 * 65);
  expect(position?.worst).toBeCloseTo(40 * 65);
  // The spread widens to 55 at the prices it can be closed at: past +35% of the 40 paid.
  live.spot(25005, at("10:22:00"));
  quote(25100, "CE", 69.8, 70, at("10:22:00.200"));
  quote(25000, "CE", 125, 125.2, at("10:22:00.400"));
  live.spot(25006, at("10:22:02"));
  const [trade] = live.trades;
  expect(trade?.left).toBe("target");
  expect(trade?.gross).toBeCloseTo((125 - 100 - (70 - 60)) * 65);
  expect(trade?.net).toBeLessThan(trade?.gross ?? 0);
  expect(live.open.size).toBe(0);
  expect(liveText(live.trades, live.tactics)).toContain("momentum-debit");
});
