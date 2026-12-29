// SPDX-License-Identifier: Apache-2.0
/**
 * When a resting order would have been filled, and at what price, from the bars that traded since. Where a bar
 * leaves it open, the worse answer for the account is taken: paper results should not flatter.
 */
import { isOption } from "../contracts/option.js";
import type { Order } from "./book.js";

export type Bar = { start: string; open: number; high: number; low: number; close: number };
export type Fill = { at: string; price: number; basis: string };

/** What a market or stop order loses to the spread and to its own size, in each direction. */
export const SLIPPAGE = 0.0005;
const paise = (value: number) => Math.round(value * 100) / 100;
/** Options are quoted wider: what crossing the spread costs, at least a tick. */
const OPTION_SLIPPAGE = 0.01;
const TICK = 0.05;
export function slipped(order: Pick<Order, "side" | "key">, price: number): number {
  const lost = isOption(order.key) ? Math.max(TICK, price * OPTION_SLIPPAGE) : price * SLIPPAGE;
  return Math.max(TICK, paise(order.side === "BUY" ? price + lost : price - lost));
}

/** Whether `bar` fills `order`, and how. */
export function fillIn(order: Order, bar: Bar): Fill | undefined {
  const { type, side, price } = order;
  if (type === "MARKET") return { at: bar.start, price: slipped(order, bar.open), basis: "the open" };
  if (price === undefined) return undefined;
  if (type === "LIMIT") {
    // A price only touched may have left the order waiting in the queue: it has to be passed.
    if (side === "BUY" && (bar.open <= price || bar.low < price))
      return { at: bar.start, price: Math.min(bar.open, price), basis: "the limit" };
    if (side === "SELL" && (bar.open >= price || bar.high > price))
      return { at: bar.start, price: Math.max(bar.open, price), basis: "the limit" };
    return undefined;
  }
  // A gap past the trigger fills at the open, not at the trigger.
  if (side === "SELL" && bar.low <= price)
    return { at: bar.start, price: slipped(order, Math.min(bar.open, price)), basis: "the stop" };
  if (side === "BUY" && bar.high >= price)
    return { at: bar.start, price: slipped(order, Math.max(bar.open, price)), basis: "the stop" };
  return undefined;
}

/**
 * The first fill among `orders`, which are alternatives (one group) or a single order, over `bars` in order.
 * Within one bar which came first is not known: a stop is taken before a target.
 */
export function firstFill(
  orders: readonly (Order & { at: string })[],
  bars: readonly Bar[],
): { order: Order; fill: Fill } | undefined {
  const ranked = [...orders].sort((a, b) => Number(b.type === "STOP") - Number(a.type === "STOP"));
  for (const bar of bars)
    for (const order of ranked) {
      // In the bar a purchase was made in, the high may have come before it: its target waits for the next bar.
      if (order.type === "LIMIT" && order.group && order.at === bar.start) continue;
      const fill = fillIn(order, bar);
      if (fill) return { order, fill };
    }
  return undefined;
}
