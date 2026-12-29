// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { tooLate, worthFollowing } from "../src/cli/live.js";
import { backtest, type Result } from "../src/swing/backtest.js";
import { candlesAllow, candlesAt, filtered } from "../src/swing/candles.js";
import { chartText } from "../src/swing/chart.js";
import { isRule, liquid, ruleOf, tradable } from "../src/swing/desk.js";
import { soundness } from "../src/swing/fundamentals.js";
import { type Config, ensembleNow, panelOf, runConfig, statsOf, targetsAt } from "../src/swing/portfolio.js";
import { atr, ema, type Prices, RULES, rsi, sharesFor, sma } from "../src/swing/rules.js";
import { bayesian, dickeyFuller, pairs, rotation } from "../src/swing/systems.js";
import { luckOf, mostTraded, normalInverse } from "../src/swing/walk.js";

/** Sessions on weekdays from 2024-01-01 with the closes given; each day's range is 1% either side. */
function prices(
  symbol: string,
  closes: readonly number[],
  volume: (i: number) => number = () => 1000,
): Prices {
  const dates: string[] = [];
  for (let day = Date.parse("2024-01-01T00:00:00Z"); dates.length < closes.length; day += 86_400_000)
    if (![0, 6].includes(new Date(day).getUTCDay())) dates.push(new Date(day).toISOString().slice(0, 10));
  return {
    symbol,
    name: symbol,
    dates,
    open: closes.map((close, i) => closes[i - 1] ?? close),
    high: closes.map((close, i) => Math.max(close, closes[i - 1] ?? close) * 1.01),
    low: closes.map((close, i) => Math.min(close, closes[i - 1] ?? close) * 0.99),
    close: [...closes],
    volume: closes.map((_, i) => volume(i)),
  };
}
const rule = (id: string) => RULES.find((one) => one.id === id) as (typeof RULES)[number];

test("the indicators", () => {
  expect(sma([1, 2, 3, 4], 2)).toEqual([null, 1.5, 2.5, 3.5]);
  expect(ema([2, 4, 6, 8], 2).at(-1)).toBe(7);
  expect(rsi([1, 2, 3, 4, 5], 2).at(-1)).toBe(100);
  expect(rsi([5, 4, 3, 2, 1], 2).at(-1)).toBe(0);
  expect(atr(prices("A", Array(30).fill(100))).at(-1)).toBeCloseTo(2, 6);
});

test("a position is sized by its stop and capped by its share of the account", () => {
  expect(sharesFor(1_000_000, 100, 95)).toBe(2000);
  expect(sharesFor(1_000_000, 100, 99.5)).toBe(2000);
  expect(sharesFor(1_000_000, 100, 80)).toBe(500);
  expect(sharesFor(1_000_000, 100, 100)).toBe(0);
});

test("a breakout needs the trend, the new high and the volume, and looks at nothing later", () => {
  // Flat at 100 for 260 sessions, then a jump to 106 on heavy volume.
  const flat = Array<number>(260).fill(100);
  const jump = prices("A", [...flat, 106, 107], (i) => (i === 260 ? 3000 : 1000));
  const reading = rule("breakout").read(jump);
  expect(reading.entry(259)).toBeNull();
  const entry = reading.entry(260);
  expect(entry?.why).toContain("3.0x usual volume");
  expect(entry?.stop).toBeLessThan(106);
  // The same day's answer does not change with what comes after it.
  const longer = prices("A", [...flat, 106, 50, 40], (i) => (i === 260 ? 3000 : 1000));
  expect(rule("breakout").read(longer).entry(260)).toEqual(entry);
  expect(
    rule("breakout")
      .read(prices("A", [...flat, 106]))
      .entry(260),
  ).toBeNull();
  expect(rule("breakout").read(longer).exit(261, 260)).toContain("20-day low");
});

test("a pullback is a sharp dip in an uptrend, sold on the bounce", () => {
  const rising = Array.from({ length: 260 }, (_, i) => 100 + i * 0.5);
  const dipped = prices("A", [...rising, 226, 222, 232]);
  const reading = rule("pullback").read(dipped);
  expect(reading.entry(259)).toBeNull();
  expect(reading.entry(261)?.why).toContain("2-day RSI");
  expect(reading.exit(262, 262)).toContain("bounced");
  // The same dip in a share below its 200-day average is left alone.
  const falling = Array.from({ length: 260 }, (_, i) => 300 - i * 0.5);
  expect(
    rule("pullback")
      .read(prices("B", [...falling, 166, 162]))
      .entry(261),
  ).toBeNull();
});

test("a backtest buys at the next open, sells at the stop, and counts its charges", () => {
  const flat = Array<number>(260).fill(100);
  // Breaks out on session 260, is bought at 106 the next morning, then falls through its stop.
  const share = prices("A", [...flat, 106, 106, 90, 90, ...Array<number>(60).fill(90)], (i) =>
    i === 260 ? 3000 : 1000,
  );
  const index = prices(
    "NIFTY",
    Array.from({ length: share.dates.length }, (_, i) => 100 + i),
  );
  const result = backtest(rule("breakout"), [share], index, share.dates[250] as string);
  expect(result.trades).toHaveLength(1);
  const [trade] = result.trades;
  expect(trade).toMatchObject({ bought: share.dates[261], sold: share.dates[262], why: "stop" });
  // Bought at the open with slippage; the stop is 2.5 ranges under the signal's close.
  expect(trade?.entry).toBeCloseTo(106.106, 3);
  expect(trade?.exit).toBeLessThan(106 - 2.5 * 2);
  expect(trade?.gain).toBeLessThan(0);
  expect(result.end).toBeCloseTo(1_000_000 + (trade?.gain ?? 0), 2);
  // About one percent of the account was at risk.
  expect(-(trade?.gain ?? 0) / 1_000_000).toBeGreaterThan(0.008);
  expect(-(trade?.gain ?? 0) / 1_000_000).toBeLessThan(0.02);
  expect(result.held.growth).toBeCloseTo(-0.1, 6);
});

test("no purchases while the index is below its 200-day average", () => {
  const flat = Array<number>(260).fill(100);
  const share = prices("A", [...flat, 106, ...Array<number>(70).fill(106)], (i) => (i === 260 ? 3000 : 1000));
  const index = prices(
    "NIFTY",
    Array.from({ length: share.dates.length }, (_, i) => 500 - i),
  );
  expect(backtest(rule("breakout"), [share], index, share.dates[250] as string).trades).toHaveLength(0);
});

test("the watcher follows only rules whose backtest was worth it", () => {
  const result = (rule: string, yearly: number, profitFactor: number | null) =>
    ({
      rule,
      profitFactor,
      own: { yearly, deepest: -0.2, growth: 0 },
      held: { yearly: 0.25, deepest: -0.2, growth: 0 },
    }) as Result;
  const chosen = worthFollowing([
    result("breakout", 0.18, 2.2),
    result("pullback", -0.01, 0.97),
    result("trend", 0.02, 1.2),
    result("x", 0.1, null),
  ]);
  expect(chosen.rules).toEqual(["breakout"]);
  expect(chosen.lines[0]).toContain("+18.0% a year");
});

test("a signal of the last close is bought during the session only near its price", () => {
  const signal = { close: 100, stop: 92 };
  expect(tooLate(signal, 101)).toBeNull();
  expect(tooLate(signal, 97)).toBeNull();
  expect(tooLate(signal, 103.5)).toContain("above");
  expect(tooLate(signal, 92)).toContain("stop");
});

test("among all listed shares a rule buys only what trades enough", () => {
  const flat = Array<number>(260).fill(100);
  // ₹106 x 3000 shares a day is far too little; x 30 lakh shares is enough.
  const thin = prices("A", [...flat, 106, 107], (i) => (i === 260 ? 3000 : 1000));
  const busy = prices("B", [...flat, 106, 107], (i) => (i === 260 ? 3_000_000 : 1_000_000));
  expect(tradable(thin, 260)).toBe(false);
  expect(tradable(busy, 260)).toBe(true);
  expect(liquid(rule("breakout")).read(thin).entry(260)).toBeNull();
  expect(liquid(rule("breakout")).read(busy).entry(260)).toEqual(rule("breakout").read(busy).entry(260));
});

/** Prices from [open, high, low, close] rows, after ten flat sessions of a range of 2. */
const candles = (...rows: [number, number, number, number][]): Prices => {
  const all = [
    ...Array.from({ length: 10 }, (): [number, number, number, number] => [100, 101, 99, 100]),
    ...rows,
  ];
  return {
    symbol: "ABC",
    name: "ABC",
    dates: all.map((_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`),
    open: all.map((row) => row[0]),
    high: all.map((row) => row[1]),
    low: all.map((row) => row[2]),
    close: all.map((row) => row[3]),
    volume: all.map(() => 1000),
  };
};

test("candlestick patterns are read from the session and those before it", () => {
  const last = (p: Prices) => candlesAt(p, p.dates.length - 1);
  expect(last(candles([100, 100.5, 96, 100.3])).bullish).toContain("hammer");
  expect(last(candles([100, 100.2, 97, 97.5], [97.2, 100.8, 97, 100.5])).bullish).toContain(
    "bullish engulfing",
  );
  expect(
    last(candles([100, 100.2, 95, 95.5], [95, 95.4, 94.2, 94.8], [95.2, 99, 95, 98.8])).bullish,
  ).toContain("morning star");
  expect(last(candles([100, 104, 99.8, 100.3])).bearish).toContain("shooting star");
  expect(last(candles([100, 103, 99.8, 102.8], [103, 103.2, 99, 99.5])).bearish).toContain(
    "bearish engulfing",
  );
  expect(last(candles([100, 101, 99, 100]))).toEqual({ bullish: [], bearish: [] });
});

test("a candle filter lets a rule buy only when the candles agree, and leaves its sales alone", () => {
  const always = {
    id: "always",
    name: "Always",
    idea: "Buy.",
    holds: "",
    read: () => ({ entry: () => ({ stop: 90, why: "always" }), exit: () => "sell" }),
  };
  const hammer = candles([100, 100.5, 96, 100.3]);
  const flat = candles([100, 101, 99, 100]);
  const star = candles([100, 104, 99.8, 100.3]);
  const at = (p: Prices, filter: "candles" | "nobear") =>
    filtered(always, filter)
      .read(p)
      .entry(p.dates.length - 1);
  expect(at(hammer, "candles")?.why).toBe("always; candles: hammer");
  expect(at(flat, "candles")).toBeNull();
  expect(at(flat, "nobear")?.stop).toBe(90);
  expect(at(star, "nobear")).toBeNull();
  // A bullish candle two sessions back still confirms.
  const later = candles([100, 100.5, 96, 100.3], [100.3, 101, 100, 100.6], [100.6, 101.2, 100.2, 100.8]);
  expect(candlesAllow(later, later.dates.length - 1, "candles")).toBe("hammer 2 sessions before");
  expect(filtered(always, "candles").read(flat).exit(5, 1)).toBe("sell");
  expect(ruleOf("breakout+candles").id).toBe("breakout+candles");
  expect(isRule("trend+nobear")).toBe(true);
  expect(isRule("trend+other")).toBe(false);
  expect(chartText(hammer, 11, false)).toContain("bullish: hammer");
});

test("a company is sound when it earns, is not deep in debt and is not shrinking fast", () => {
  expect(
    soundness({ profit_margin: 0.12, return_on_equity: 0.18, debt_to_equity: 0.4, revenue_growth: 0.1 })
      .sound,
  ).toBe(true);
  expect(soundness({ profit_margin: -0.02, return_on_equity: 0.18 }).why).toContain("not making a profit");
  expect(soundness({ profit_margin: 0.1, return_on_equity: 0.04 }).sound).toBe(false);
  expect(soundness({ profit_margin: 0.1, return_on_equity: 0.2, debt_to_equity: 3.2 }).sound).toBe(false);
  // A bank's debt is its business.
  expect(
    soundness({
      sector: "Financial Services",
      profit_margin: 0.2,
      return_on_equity: 0.15,
      debt_to_equity: 9,
    }).sound,
  ).toBe(true);
  expect(soundness({ profit_margin: 0.1, revenue_growth: -0.3, earnings_growth: -0.4 }).sound).toBe(false);
  expect(soundness({})).toEqual({ sound: true, why: "no figures to check" });
});

test("the most traded shares of a month are chosen from the sessions before it only", () => {
  const days = Array.from({ length: 200 }, (_, i) =>
    new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
  );
  const share = (symbol: string, volume: (i: number) => number): Prices => ({
    symbol,
    name: symbol,
    dates: days,
    open: days.map(() => 100),
    high: days.map(() => 100),
    low: days.map(() => 100),
    close: days.map(() => 100),
    volume: days.map((_, i) => volume(i)),
  });
  // B trades little until the last sessions of June, then far more than A.
  const cut = days.findIndex((date) => date >= "2026-06-25");
  const member = mostTraded([share("A", () => 1000), share("B", (i) => (i >= cut ? 100000 : 10))], 1);
  expect(member("A", "2026-03-15")).toBe(false);
  expect(member("A", "2026-06-10")).toBe(true);
  expect(member("B", "2026-06-30")).toBe(false);
  expect(member("B", "2026-07-02")).toBe(true);
});

test("a result's chance of being real falls when many rules were tried", () => {
  expect(normalInverse(0.975)).toBeCloseTo(1.959964, 4);
  expect(normalInverse(0.01)).toBeCloseTo(-2.326348, 4);
  // A steady small gain with noise that repeats: a clear edge alone, less sure as the best of several.
  let value = 100;
  const daily = [value];
  for (let i = 0; i < 500; i++) {
    value *= 1 + 0.0006 + 0.01 * Math.sin(i * 1.7);
    daily.push(value);
  }
  const alone = luckOf(daily);
  const among = luckOf(daily, [alone?.sharpe ?? 0, 0.2, -0.3, 0.9, 0.1, -0.5, 0.4]);
  expect(alone?.deflated).toBeNull();
  expect(alone?.real).toBeGreaterThan(0.9);
  expect(among?.deflated).toBeLessThan(alone?.real ?? 0);
  expect(luckOf([100, 101])).toBeNull();
});

test("the systems: a spread that returns passes the test, a rising share is rotated into, a pair earns its spread", () => {
  const n = 700;
  const days = Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(2023, 0, 2 + i)).toISOString().slice(0, 10),
  );
  const share = (symbol: string, close: (i: number) => number): Prices => {
    const closes = days.map((_, i) => close(i));
    return {
      symbol,
      name: symbol,
      dates: days,
      open: closes,
      high: closes,
      low: closes,
      close: closes,
      volume: days.map(() => 1e6),
    };
  };
  // Noise that is pulled back to zero each day, from a fixed seed.
  let seed = 7;
  const noise = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648 - 0.5;
  };
  const pulled = (length: number) => {
    let level = 0;
    return Array.from({ length }, () => {
      level = 0.7 * level + noise();
      return level;
    });
  };
  const wave = pulled(300);
  let wandered = 0;
  const walk = Array.from({ length: 300 }, () => {
    wandered += noise();
    return wandered;
  });
  expect(dickeyFuller(wave)).toBeLessThan(-3.5);
  expect(dickeyFuller(walk)).toBeGreaterThan(-3.5);

  const all = () => true;
  // The index rises calmly, so the regime is on; UP rises, DOWN falls: the rotation holds UP only.
  const index = share("NIFTY", (i) => 100 * 1.0004 ** i);
  const turned = rotation(
    [share("UP", (i) => 100 * 1.001 ** i), share("DOWN", (i) => 100 * 0.999 ** i)],
    index,
    days.slice(300),
    all,
  );
  expect(turned.at(-1)).toBeGreaterThan(1);
  // It falls, so the index is below its average: cash throughout.
  expect(
    rotation(
      [share("UP", (i) => 100 * 1.001 ** i)],
      share("NIFTY", (i) => 100 * 0.999 ** i),
      days.slice(300),
      all,
    ).at(-1),
  ).toBe(1);

  // Two shares on one slow path, one of them swinging around it: the pair earns from the swings.
  const base = (i: number) => 100 * Math.exp(0.0003 * i + 0.05 * Math.sin(i / 50));
  const swing = pulled(n);
  const paired = pairs(
    [share("A", (i) => base(i) * Math.exp(0.06 * (swing[i] as number))), share("B", base)],
    days,
    all,
  );
  expect(paired.at(-1)).toBeGreaterThan(1);

  // The allocation gives nothing in the first year, then all to the one that earns.
  const earns = Array.from({ length: 400 }, (_, i) => 1.001 ** i * (1 + 0.002 * Math.sin(i)));
  const loses = Array.from({ length: 400 }, (_, i) => 0.999 ** i * (1 + 0.002 * Math.sin(i)));
  const mixed = bayesian([earns, loses]);
  expect(mixed.curve[200]).toBe(1);
  expect(mixed.weights[0]).toBeCloseTo(1, 6);
  expect(mixed.curve.at(-1)).toBeGreaterThan(1.05);
});

test("the monthly portfolio holds the strongest calm members, sees nothing ahead, and goes to cash when the regime is off", () => {
  const n = 420;
  const dates = Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
  );
  const share = (symbol: string, close: (i: number) => number) => {
    const closes = dates.map((_, i) => close(i));
    return { symbol, name: symbol, dates, open: closes, close: closes };
  };
  const shares = [
    share("STRONG", (i) => 100 * 1.002 ** i),
    share("MILD", (i) => 100 * 1.0005 ** i),
    share("FALLING", (i) => 100 * 0.999 ** i),
    // Rises as fast as STRONG but swings widely: the calm one is preferred with it.
    share("WILD", (i) => 100 * 1.002 ** i * (i % 2 ? 1.06 : 1)),
  ];
  const up = dates.map((_, i) => 100 * 1.0004 ** i);
  const panel = panelOf(dates, up, shares, () => true);
  const config: Config = {
    signal: "mom",
    look: 252,
    skip: 21,
    hold: 2,
    trend: true,
    regime: "trend",
    weight: "equal",
    target: null,
  };
  const names = (targets: Map<number, number>) =>
    [...targets.keys()].map((k) => panel.shares[k]?.symbol).sort();
  expect(names(targetsAt(panel, config, n))).toEqual(["STRONG", "WILD"]);
  expect(names(targetsAt(panel, { ...config, signal: "momlowvol", hold: 1 }, n))).toEqual(["STRONG"]);
  expect([...targetsAt(panel, config, n).values()]).toEqual([0.5, 0.5]);
  // Nothing ahead: the choice for session 300 is the same whatever comes from it on.
  const changed = panelOf(
    dates,
    up,
    [share("STRONG", (i) => (i >= 300 ? 1 : 100 * 1.002 ** i)), ...shares.slice(1)],
    () => true,
  );
  expect(names(targetsAt(changed, config, 300))).toEqual(names(targetsAt(panel, config, 300)));
  // The index below its average: cash, and an account that does not move.
  const down = panelOf(
    dates,
    dates.map((_, i) => 100 * 0.999 ** i),
    shares,
    () => true,
  );
  expect(targetsAt(down, config, n).size).toBe(0);
  expect(statsOf(runConfig(down, config, 260)).yearly).toBe(0);
  const made = statsOf(runConfig(panel, config, 260));
  expect(made.yearly).toBeGreaterThan(0.3);
  expect(ensembleNow(panel, [config, { ...config, hold: 1 }]).size).toBe(2);
});
