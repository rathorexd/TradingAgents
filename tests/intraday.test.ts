// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import type { Minute } from "../src/data/india/upstox.js";
import { tokenEnds } from "../src/data/india/upstox.js";
import { decodeFeed, UpstoxFeed } from "../src/data/india/upstox-feed.js";
import { Book, intradayCharges, LIMITS, playMinute, testTactics } from "../src/intraday/book.js";
import { TickDriver } from "../src/intraday/desk.js";
import { frame, Tape } from "../src/intraday/screen.js";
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

test("the live screen: a share's last price, its day's change, its average price and what does not fit", () => {
  const at = (clock: string) => Date.parse(`2026-12-30T${clock}+05:30`);
  const tape = new Tape();
  const tick = (symbol: string, clock: string, price: number, volume: number) =>
    tape.add(
      { symbol, at: at(clock), price, size: 1, bid: price - 0.05, ask: price + 0.05, volume },
      at(clock),
    );
  tick("ABC", "09:15:01", 100, 1000);
  // 300 shares at 102 and 100 at 104 since: the average of the trades seen leaves out the first tick's day volume.
  tick("ABC", "09:15:02", 102, 1300);
  tick("ABC", "09:15:03", 104, 1400);
  for (const symbol of ["B", "C", "D", "E"]) tick(symbol, "09:15:04", 50, 10);
  const quote = tape.quotes.get("ABC");
  expect(quote?.way).toBe(1);
  expect((quote?.value ?? 0) / (quote?.traded ?? 1)).toBeCloseTo((100 + 300 * 102 + 100 * 104) / 401, 6);
  const view = {
    day: "2026-12-30",
    now: at("09:15:05"),
    tape,
    books: [],
    closes: new Map([["ABC", 100]]),
    events: ["09:15:03  orb: BUY 10 ABC"],
    following: true,
    colour: false,
    sort: "name" as const,
  };
  const lines = frame({ ...view, rows: 60, columns: 200 });
  expect(lines[0]).toContain("7 ticks of 5 shares");
  expect(lines.find((line) => line.startsWith("ABC"))).toMatch(/104\.00\s+\+4\.00%\s+103\.95\s+104\.05/);
  expect(lines.some((line) => line.includes("orb: BUY 10 ABC"))).toBe(true);
  expect(lines.some((line) => line.includes("\x1b"))).toBe(false);
  // A low and narrow window: rows are cut to its width, and the shares left out are counted.
  const small = frame({ ...view, rows: 10, columns: 40, colour: true });
  expect(small.some((line) => line.includes("and 3 more shares"))).toBe(true);
  expect(
    small.every(
      (line) => line.replace(new RegExp(`${String.fromCharCode(27)}\\[[\\d;]*m`, "g"), "").length <= 40,
    ),
  ).toBe(true);
});

test("the feed replaces a socket that stays open but sends nothing, and asks for the same instruments again", async () => {
  const sockets: { sent: string[]; closed: boolean }[] = [];
  class Silent {
    static OPEN = 1;
    readyState = 1;
    binaryType = "";
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: (() => void) | null = null;
    readonly record = { sent: [] as string[], closed: false };
    constructor() {
      sockets.push(this.record);
      setTimeout(() => this.onopen?.(), 0);
    }
    send(bytes: Uint8Array) {
      this.record.sent.push(new TextDecoder().decode(bytes));
    }
    close() {
      this.record.closed = true;
    }
  }
  const real = globalThis.WebSocket;
  globalThis.WebSocket = Silent as unknown as typeof WebSocket;
  const said: string[] = [];
  const feed = new UpstoxFeed(
    async () => "wss://feed.test",
    (line) => said.push(line),
    40,
  );
  try {
    feed.subscribe(["NSE_EQ|INE002A01018"], "full");
    await feed.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(sockets[0]?.closed).toBe(true);
    expect(sockets[1]?.sent.join("")).toContain("NSE_EQ|INE002A01018");
    expect(said[0]).toContain("sent nothing");
    // Each silent connection doubles the wait: far fewer than one every 40 ms.
    expect(sockets.length).toBeLessThanOrEqual(3);
  } finally {
    feed.stop();
    globalThis.WebSocket = real;
  }
});
