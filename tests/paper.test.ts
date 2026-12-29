// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataError } from "../src/data/errors.js";
import { PaperBroker } from "../src/paper/broker.js";
import { deliveryCharges, optionCharges } from "../src/paper/charges.js";
import type { Bar } from "../src/paper/fills.js";
import type { Action, PaperMarket } from "../src/paper/market.js";
import { sessionFrom } from "../src/paper/session.js";

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A market whose clock, price, bars and actions the test sets. 2026-12-21 is a Monday. */
async function desk(cash = 1_000_000) {
  const state = {
    now: "2026-12-21T05:00:00.000Z",
    price: 1000,
    bars: [] as Bar[],
    actions: [] as Action[],
    live: true,
    down: false,
    /** Options by key: bid, ask; and what expired ones' underlying settled at. */
    options: new Map<string, { bid: number | null; ask: number | null }>(),
    settled: null as number | null,
  };
  const market: PaperMarket = {
    price: async (key) => ({
      price: optionMiddle(state.options.get(key)) ?? state.price,
      ...(state.options.has(key) ? { option: { ...(state.options.get(key) as Quoted), lot: 65 } } : {}),
      at: state.live ? state.now : "2026-12-01T05:00:00.000Z",
      day: state.live ? state.now.slice(0, 10) : "2026-12-01",
      name: key,
    }),
    bars: async (_key, from) => state.bars.filter((bar) => Date.parse(bar.start) >= Date.parse(from)),
    actions: async () => {
      if (state.down) throw new DataError("unavailable", "NSE did not answer", { source: "NSE" });
      return state.actions;
    },
    settlement: async () => state.settled,
    holidays: async () => new Set(["2026-12-25"]),
    benchmark: async () => 25_000,
  };
  const dir = await mkdtemp(join(tmpdir(), "paper-"));
  made.push(dir);
  const broker = new PaperBroker(dir, market, () => new Date(state.now));
  await broker.open(cash);
  return { state, broker };
}
type Quoted = { bid: number | null; ask: number | null };
const optionMiddle = (one: Quoted | undefined) => (one?.bid && one.ask ? (one.bid + one.ask) / 2 : undefined);
const bar = (start: string, open: number, high: number, low: number, close = open): Bar => ({
  start,
  open,
  high,
  low,
  close,
});
const buy = { symbol: "RELIANCE", side: "BUY" as const, by: "user" as const };

test("charges on a delivery trade follow Zerodha's list", () => {
  expect(deliveryCharges("BUY", 100_000, "XNSE", false)).toEqual({
    stt: 100,
    exchange: 3.07,
    sebi: 0.1,
    stamp: 15,
    gst: 0.57,
    dp: 0,
    total: 118.74,
  });
  expect(deliveryCharges("SELL", 100_000, "XNSE", true).total).toBe(119.08);
});

test("sessions skip weekends and holidays", () => {
  const holidays = new Set(["2026-12-25"]);
  expect(sessionFrom(Date.parse("2026-12-24T11:00:00Z"), holidays)).toMatchObject({
    date: "2026-12-28",
    open: false,
  });
  expect(sessionFrom(Date.parse("2026-12-24T09:00:00Z"), holidays)).toMatchObject({
    date: "2026-12-24",
    open: true,
  });
});

test("a market order in the session fills at once, with slippage and charges", async () => {
  const { broker } = await desk();
  const { view } = await broker.place({ ...buy, quantity: 100 });
  const [trade] = view.account.trades;
  expect(trade?.price).toBe(1000.5);
  expect(view.account.cash).toBeCloseTo(1_000_000 - 100_050 - (trade?.charges ?? 0), 2);
  expect(view.holdings[0]).toMatchObject({ key: "XNSE:RELIANCE", quantity: 100 });
});

test("an order on a stale price waits for the next bar's open", async () => {
  const { state, broker } = await desk();
  state.now = "2026-12-21T12:00:00.000Z";
  state.live = false;
  expect((await broker.place({ ...buy, quantity: 10 })).view.account.open).toHaveLength(1);
  state.now = "2026-12-22T05:00:00.000Z";
  state.bars = [bar("2026-12-22T03:45:00Z", 1040, 1050, 1030)];
  const view = await broker.view();
  expect(view.account.trades[0]).toMatchObject({ price: 1040.52, at: "2026-12-22T03:45:00Z" });
});

test("a queued purchase sets its cost aside", async () => {
  const { state, broker } = await desk();
  state.live = false;
  const { view } = await broker.place({ ...buy, quantity: 100 });
  expect(view.available).toBeCloseTo(
    1_000_000 - 100_050 - deliveryCharges("BUY", 100_050, "XNSE", false).total,
    2,
  );
});

test("a stop waits while corporate actions cannot be read", async () => {
  const { state, broker } = await desk();
  await broker.place({ ...buy, quantity: 100, stop: 900 });
  state.now = "2026-12-22T05:00:00.000Z";
  state.price = 500;
  state.bars = [bar("2026-12-22T03:45:00Z", 500, 505, 495)];
  state.down = true;
  const view = await broker.view();
  expect(view.account.open).toHaveLength(1);
  expect(view.news[0]).toContain("were not checked");
});

test("a day limit fills only when passed, and expires with its session", async () => {
  const { state, broker } = await desk();
  await broker.place({ ...buy, quantity: 10, type: "LIMIT", price: 950 });
  state.bars = [bar("2026-12-21T05:15:00Z", 990, 995, 950)];
  state.now = "2026-12-21T06:00:00.000Z";
  expect((await broker.view()).account.open).toHaveLength(1);
  state.bars.push(bar("2026-12-22T03:45:00Z", 900, 910, 890));
  state.now = "2026-12-22T05:00:00.000Z";
  const { account } = await broker.view();
  expect(account.trades).toHaveLength(0);
  expect(account.ended[0]).toMatchObject({ status: "expired", at: "2026-12-21T10:00:00.000Z" });
});

test("a stop and a target are alternatives, the stop first, and a gap fills at the open", async () => {
  const { state, broker } = await desk();
  const placed = await broker.place({ ...buy, quantity: 100, stop: 950, target: 1100 });
  expect(placed.view.account.open.map((one) => one.type)).toEqual(["STOP", "LIMIT"]);
  state.bars = [bar("2026-12-22T03:45:00Z", 930, 1120, 920)];
  state.now = "2026-12-22T05:00:00.000Z";
  const { account } = await broker.view();
  expect(account.open).toHaveLength(0);
  expect(account.trades.at(-1)).toMatchObject({ side: "SELL", price: 929.54, quantity: 100 });
  expect(account.ended[0]).toMatchObject({ status: "cancelled" });
  expect(account.positions.size).toBe(0);
});

test("a target does not fill in the bar its purchase was made in", async () => {
  const { state, broker } = await desk();
  state.live = false;
  await broker.place({ ...buy, quantity: 10, type: "LIMIT", price: 980, target: 1050 });
  state.bars = [bar("2026-12-21T05:15:00Z", 1040, 1060, 970)];
  state.now = "2026-12-21T06:00:00.000Z";
  expect((await broker.view()).account.trades).toHaveLength(1);
  state.bars.push(bar("2026-12-21T05:30:00Z", 1000, 1055, 1000));
  expect((await broker.view()).account.trades.at(-1)).toMatchObject({ side: "SELL", price: 1050 });
});

test("the account refuses what it cannot or may not do", async () => {
  const { state, broker } = await desk();
  const refused = (request: Partial<Parameters<PaperBroker["place"]>[0]>) =>
    expect(broker.place({ ...buy, quantity: 10, ...request })).rejects;
  await refused({ quantity: 300 }).toThrow("At most 249 shares fit");
  await refused({ side: "SELL" }).toThrow("does not sell short");
  await refused({ quantity: 1.5 }).toThrow("whole number");
  await refused({ type: "LIMIT", price: 700 }).toThrow("more than 20%");
  await refused({ stop: 1100 }).toThrow("The stop goes below");
  await refused({ symbol: "AAPL.US" }).toThrow("not an NSE or BSE share");
  await broker.place({ ...buy, quantity: 200 });
  await broker.place({
    symbol: "RELIANCE",
    side: "SELL",
    quantity: 150,
    type: "LIMIT",
    price: 1100,
    by: "user",
  });
  await refused({ side: "SELL", quantity: 100 }).toThrow("50 of the 200");
  // Down more than 3% since yesterday's mark: no more buying, but selling goes on.
  state.now = "2026-12-22T05:00:00.000Z";
  state.price = 820;
  await refused({ symbol: "TCS" }).toThrow("stops buying");
  await broker.place({ symbol: "RELIANCE", side: "SELL", quantity: 50, by: "user" });
});

test("a bonus and a dividend reach what was held on the ex-date, once", async () => {
  const { state, broker } = await desk();
  await broker.place({ ...buy, quantity: 100, stop: 900 });
  state.now = "2026-12-22T05:00:00.000Z";
  state.price = 500;
  state.actions = [
    { ex: "2026-12-22", type: "split", value: 2 },
    { ex: "2026-12-21", type: "dividend", value: 5 },
  ];
  // Prices of the day before, restated for the bonus: the stop at 900 was not reached.
  state.bars = [bar("2026-12-21T06:00:00Z", 500, 505, 495), bar("2026-12-22T03:45:00Z", 500, 505, 495)];
  await broker.view();
  const view = await broker.view();
  expect(view.holdings[0]).toMatchObject({ quantity: 200, average: 500.25 });
  expect(view.account.open).toHaveLength(0);
  // Bought after that ex-date's open, so there is no dividend.
  expect(view.account.dividends).toBe(0);
  state.now = "2026-12-23T05:00:00.000Z";
  state.actions.push({ ex: "2026-12-23", type: "dividend", value: 3 });
  await broker.view();
  expect((await broker.view()).account.dividends).toBe(600);
});

test("a split and a bonus on one day both count", async () => {
  const { state, broker } = await desk();
  await broker.place({ ...buy, quantity: 100 });
  state.now = "2026-12-22T05:00:00.000Z";
  state.price = 250;
  state.actions = [
    { ex: "2026-12-22", type: "split", value: 2 },
    { ex: "2026-12-22", type: "split", value: 2 },
  ];
  await broker.view();
  expect((await broker.view()).holdings[0]?.quantity).toBe(400);
});

test("two uses at once do not spend the same money twice", async () => {
  const { broker } = await desk(100_000);
  await broker.setLimits({ position: 100 });
  const both = await Promise.allSettled([
    broker.place({ ...buy, quantity: 60 }),
    broker.place({ ...buy, quantity: 60 }),
  ]);
  expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect((await broker.view()).account.cash).toBeGreaterThan(0);
});

const CALL = "NIFTY-29DEC26-25500-CE";
const FAR = "NIFTY-29DEC26-25700-CE";
const option = (symbol: string, side: "BUY" | "SELL", quantity = 1) => ({
  symbol,
  side,
  quantity,
  by: "user" as const,
});

test("an option is bought in lots at the ask and sold at the bid, with its charges", async () => {
  const { state, broker } = await desk();
  state.options.set(`NFO:${CALL}`, { bid: 137, ask: 138 });
  const { view, order } = await broker.place(option(CALL, "BUY", 2));
  expect(order).toMatchObject({ quantity: 130, lot: 65, opens: true });
  expect(view.account.trades[0]).toMatchObject({ price: 138, charges: optionCharges("BUY", 138 * 130) });
  expect(view.optionRisk).toBeCloseTo(137.5 * 130, 2);
  const sold = await broker.place(option(CALL, "SELL", 2));
  expect(sold.view.account.trades[1]).toMatchObject({ price: 137, gain: -130 });
  expect(sold.view.account.positions.size).toBe(0);
});

test("option charges follow Zerodha's list", () => {
  // ₹20, exchange 0.03553%, SEBI, GST on those; STT 0.15% on a sale, stamp 0.003% on a purchase.
  expect(optionCharges("BUY", 100_000)).toBe(68.64);
  expect(optionCharges("SELL", 100_000)).toBe(215.64);
});

test("an option is sold short only when another covers it, and the worst case is set aside", async () => {
  const { state, broker } = await desk();
  state.options.set(`NFO:${CALL}`, { bid: 137, ask: 138 });
  state.options.set(`NFO:${FAR}`, { bid: 50, ask: 51 });
  await expect(broker.place(option(CALL, "SELL"))).rejects.toThrow("can lose without limit");
  // A bear call spread: buy the far call, then sell the near one. It can lose 200 points a unit.
  await broker.place(option(FAR, "BUY"));
  const { view } = await broker.place(option(CALL, "SELL"));
  expect(view.margin).toBe(200 * 65);
  expect(view.available).toBeCloseTo(view.account.cash - 13_000, 2);
  // The cover cannot be sold while the short stands.
  await expect(broker.place(option(FAR, "SELL"))).rejects.toThrow("covers an option you sold");
  await broker.place(option(CALL, "BUY"));
  expect((await broker.place(option(FAR, "SELL"))).view.margin).toBe(0);
});

test("options together stay within the account's limit", async () => {
  const { state, broker } = await desk(100_000);
  state.options.set(`NFO:${CALL}`, { bid: 137, ask: 138 });
  await expect(broker.place(option(CALL, "BUY", 2))).rejects.toThrow("options could lose 17.9%");
  await broker.place(option(CALL, "BUY", 1));
});

test("options held to expiry settle in cash at the underlying's final price", async () => {
  const { state, broker } = await desk();
  state.options.set(`NFO:${CALL}`, { bid: 137, ask: 138 });
  state.options.set(`NFO:${FAR}`, { bid: 50, ask: 51 });
  await broker.place(option(CALL, "BUY"));
  await broker.place(option(FAR, "SELL"));
  state.now = "2026-12-29T11:00:00.000Z";
  expect((await broker.view()).news.join()).toContain("settlement price is not out yet");
  state.settled = 25_800;
  const { account, margin } = await broker.view();
  expect(account.positions.size).toBe(0);
  expect(margin).toBe(0);
  // 300 points on the call bought, less 100 on the one sold, less what the spread cost.
  expect(account.settlements.map((one) => one.value)).toEqual([300, 100]);
  expect(account.realised).toBeCloseTo((300 - 138) * 65 - (100 - 50) * 65, 2);
});

test("an option with a stop cannot become the cover of one sold", async () => {
  const { state, broker } = await desk();
  state.options.set(`NFO:${CALL}`, { bid: 137, ask: 138 });
  state.options.set(`NFO:${FAR}`, { bid: 50, ask: 51 });
  await broker.place({ ...option(FAR, "BUY"), stop: 20 });
  await expect(broker.place(option(CALL, "SELL"))).rejects.toThrow("cancel it first");
});
