// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { Minute } from "../src/data/india/upstox.js";
import { tokenEnds } from "../src/data/india/upstox.js";
import { decodeFeed } from "../src/data/india/upstox-feed.js";
import { Book, intradayCharges, LIMITS, playMinute, testTactics } from "../src/intraday/book.js";
import { TickDriver } from "../src/intraday/desk.js";
import { TACTICS, type Tactic } from "../src/intraday/tactics.js";

// Protocol buffers written by hand, as Upstox's feed writes them.
const varint = (value: number): number[] => {
  const out: number[] = [];
  let rest = value;
  while (rest >= 128) {
    out.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  return [...out, rest];
};
const double = (field: number, value: number) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return [field * 8 + 1, ...bytes];
};
const whole = (field: number, value: number) => [field * 8, ...varint(value)];
const part = (field: number, body: number[]) => [field * 8 + 2, ...varint(body.length), ...body];
const text = (field: number, value: string) => part(field, [...new TextEncoder().encode(value)]);

test("a message of the tick feed is read: the trade, the best bid and ask, the greeks and the market's state", () => {
  const at = Date.parse("2026-12-30T04:00:01.250Z");
  const ltpc = [...double(1, 1221.5), ...whole(2, at), ...whole(3, 25), ...double(4, 1230.4)];
  const level = [...whole(1, 300), ...double(2, 1221.4), ...whole(3, 120), ...double(4, 1221.6)];
  const worse = [...whole(1, 900), ...double(2, 1221.3), ...whole(3, 800), ...double(4, 1221.7)];
  const market = [
    ...part(1, ltpc),
    ...part(2, [...part(1, level), ...part(1, worse)]),
    ...part(3, [...double(1, 0.52), ...double(2, -9.1)]),
    ...double(5, 1224.2),
    ...whole(6, 9_867_865),
    ...double(7, 1500),
    ...double(8, 0.106),
  ];
  const share = [
    ...text(1, "NSE_EQ|INE002A01018"),
    ...part(2, [...part(2, part(1, market)), ...whole(4, 1)]),
  ];
  const index = [
    ...text(1, "NSE_INDEX|Nifty 50"),
    ...part(2, part(2, part(2, part(1, [...double(1, 25274.85), ...whole(2, at), ...double(4, 25390.65)])))),
  ];
  const state = part(4, part(1, [...text(1, "NSE_EQ"), ...whole(2, 2)]));
  const read = decodeFeed(
    Uint8Array.from([...whole(1, 1), ...part(2, share), ...part(2, index), ...whole(3, at + 40), ...state]),
  );
  expect(read.type).toBe("live");
  expect(read.at).toBe(at + 40);
  expect(read.segments).toEqual({ NSE_EQ: "NORMAL_OPEN" });
  expect(read.ticks[0]).toEqual({
    key: "NSE_EQ|INE002A01018",
    price: 1221.5,
    at,
    size: 25,
    close: 1230.4,
    bidSize: 300,
    bid: 1221.4,
    askSize: 120,
    ask: 1221.6,
    delta: 0.52,
    theta: -9.1,
    average: 1224.2,
    volume: 9_867_865,
    oi: 1500,
    iv: 0.106,
  });
  expect(read.ticks[1]).toEqual({ key: "NSE_INDEX|Nifty 50", price: 25274.85, at, size: 0, close: 25390.65 });
});

test("a token says when it runs out, and one that says nothing has no end", () => {
  const body = Buffer.from(JSON.stringify({ exp: 1_830_000_000 })).toString("base64url");
  expect(tokenEnds(`a.${body}.c`)).toBe(1_830_000_000_000);
  expect(tokenEnds("not a token")).toBeUndefined();
});

const minute = (clock: string, open: number, high: number, low: number, close: number): Minute => ({
  t: Date.parse(`2026-12-30T${clock}:00+05:30`),
  open,
  high,
  low,
  close,
  volume: 1000,
});
/** Buys on the first minute it sees, with a stop 1 below and a target 2 above its close. */
const once: Tactic = {
  id: "once",
  name: "once",
  idea: "",
  start() {
    let done = false;
    return (bars) => {
      const bar = bars.at(-1) as Minute;
      if (done) return undefined;
      done = true;
      return { side: "long", stop: bar.close - 1, target: bar.close + 2, why: "test" };
    };
  },
};

test("an intraday account enters on the price after a signal, and meets its stop before its target within a minute", () => {
  const book = new Book(once);
  book.startDay(new Map());
  playMinute(book, "ABC", minute("09:15", 100, 100.2, 99.9, 100));
  expect(book.positions.size).toBe(0);
  // The next minute opens at 100.1: bought there with slippage; its low takes out the stop though its high reached the target.
  playMinute(book, "ABC", minute("09:16", 100.1, 102.5, 98.9, 101));
  const [trade] = book.trades;
  expect(trade?.entered.price).toBeCloseTo(100.1 * (1 + LIMITS.slip), 6);
  expect(trade?.left.why).toBe("stop");
  expect(trade?.left.price).toBeCloseTo(99 * (1 - LIMITS.slip), 6);
  // Sized by the risk: ₹2,500 over ₹1.13 a share would be 2,212 shares, but a position is at most ₹2 lakh.
  expect(trade?.quantity).toBe(Math.floor((LIMITS.capital * LIMITS.position) / (100.1 * (1 + LIMITS.slip))));
  expect(trade?.net).toBeLessThan((99 - 100.1) * (trade?.quantity ?? 0));
});

test("a target is met at its price, the day's end closes what is left, and charges are those of an intraday trade", () => {
  const book = new Book(once);
  book.startDay(new Map());
  playMinute(book, "ABC", minute("09:15", 100, 100, 100, 100));
  playMinute(book, "ABC", minute("09:16", 100, 102.4, 99.5, 102));
  expect(book.trades[0]?.left).toMatchObject({ why: "target", price: 102 });
  const late = new Book(once);
  late.startDay(new Map());
  playMinute(late, "ABC", minute("15:10", 100, 100, 100, 100));
  // No entry after 15:00.
  playMinute(late, "ABC", minute("15:11", 100, 100.5, 99.8, 100.2));
  expect(late.trades.length + late.positions.size).toBe(0);
  const held = new Book(once);
  held.startDay(new Map());
  playMinute(held, "ABC", minute("14:00", 100, 100, 100, 100));
  playMinute(held, "ABC", minute("14:01", 100, 100.5, 99.8, 100.2));
  playMinute(held, "ABC", minute("15:20", 100.4, 100.5, 100.3, 100.4));
  expect(held.trades[0]?.left.why).toBe("time");
  // ₹2 lakh bought and sold: ₹40 brokerage, ₹50 transaction tax, ₹11.88 exchange, ₹0.40 SEBI, ₹6 stamp, GST on the first, third and fourth.
  expect(intradayCharges(200_000, 200_000)).toBeCloseTo(
    40 + 50 + 11.88 + 0.4 + 6 + (40 + 11.88 + 0.4) * 0.18,
    2,
  );
});

test("ticks become minutes, and the same tactics trade on them as on past minutes", () => {
  const driver = new TickDriver([once]);
  driver.startDay("2026-12-30", new Map([["ABC", 99]]));
  const at = (clock: string) => Date.parse(`2026-12-30T${clock}+05:30`);
  driver.tick("ABC", { price: 100, at: at("09:15:05"), bid: 99.95, ask: 100.05, volume: 500 });
  driver.tick("ABC", { price: 100.3, at: at("09:15:40"), bid: 100.25, ask: 100.35, volume: 900 });
  expect(driver.books[0]?.positions.size).toBe(0);
  // The first tick of the next minute completes 09:15 and is the price the signal is taken at: the ask.
  driver.tick("ABC", { price: 100.4, at: at("09:16:02"), bid: 100.35, ask: 100.45, volume: 1000 });
  const position = driver.books[0]?.positions.get("ABC");
  expect(position?.entered.price).toBe(100.45);
  expect(position?.stop).toBeCloseTo(99.3, 6);
  driver.tick("ABC", { price: 102.4, at: at("09:17:30"), bid: 102.35, ask: 102.45, volume: 2000 });
  expect(driver.trades()[0]?.left).toMatchObject({ why: "target", price: 102.4 });
  // A day of flat minutes gives the real tactics nothing to do.
  const flat = Array.from({ length: 375 }, (_, i) => ({
    t: at("09:15:00") + i * 60_000,
    open: 100,
    high: 100,
    low: 100,
    close: 100,
    volume: 10,
  }));
  expect(testTactics(TACTICS, new Map([["ABC", flat]])).trades.length).toBe(0);
});
