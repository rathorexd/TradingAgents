// SPDX-License-Identifier: Apache-2.0
/**
 * The paper account's book: an append-only list of events, and the account they add up to. Nothing else is
 * kept, so the account can always be worked out again, and every rupee in it traced to an event.
 */
import type { Side } from "./charges.js";

export type Limits = {
  /** The most of the account one security may be, in percent. */
  position: number;
  /** No new purchases once the account has lost this much since the day before, in percent. */
  dailyLoss: number;
  /** The most all options together may lose, in percent of the account. */
  options: number;
  /** The most orders in a day. */
  orders: number;
};
export const DEFAULT_LIMITS: Limits = { position: 25, dailyLoss: 3, options: 10, orders: 20 };

export type OrderType = "MARKET" | "LIMIT" | "STOP";
export type Order = {
  id: string;
  key: string;
  side: Side;
  quantity: number;
  type: OrderType;
  /** A limit order's price, or a stop's trigger. */
  price?: number;
  /** A day order ends with the session it was placed for; the others stay until filled or cancelled. */
  validity: "DAY" | "GTC";
  /** Orders of one group are alternatives: one filled cancels the others. */
  group?: string;
  /** A stop and a target to place once a purchase is filled. */
  protect?: { stop?: number; target?: number };
  /** Units in a lot, for an option; its quantity is in units. */
  lot?: number;
  /** An option order that opens or adds to a position rather than closing one. */
  opens?: boolean;
  /** The swing rule that asked for it. */
  strategy?: string;
  reason?: string;
  by: "user" | "agent";
};
export type Event =
  | { kind: "opened"; at: string; cash: number; limits: Limits }
  | { kind: "limits"; at: string; limits: Limits }
  | { kind: "placed"; at: string; order: Order }
  | { kind: "filled"; at: string; order: string; price: number; charges: number; basis: string }
  | { kind: "closed"; at: string; order: string; status: "cancelled" | "expired" | "rejected"; why: string }
  | { kind: "split"; at: string; key: string; ratio: number }
  | { kind: "dividend"; at: string; key: string; perShare: number }
  /** An option's end: `value` is what a unit was worth. */
  | { kind: "settled"; at: string; key: string; value: number; charges: number }
  | { kind: "notice"; at: string; key: string; text: string }
  | { kind: "mark"; at: string; equity: number; benchmark: number | null };

/** What is held; options sold short have a negative quantity. */
export type Position = { key: string; quantity: number; average: number };
export type Settlement = {
  at: string;
  key: string;
  quantity: number;
  value: number;
  charges: number;
  gain: number;
};
export type Trade = {
  at: string;
  key: string;
  side: Side;
  quantity: number;
  price: number;
  charges: number;
  /** What closing a position made against its average price, before charges; null when it opened one. */
  gain: number | null;
  order: Order;
};
export type Account = {
  openedAt: string;
  startingCash: number;
  cash: number;
  limits: Limits;
  positions: Map<string, Position>;
  open: (Order & { at: string })[];
  trades: Trade[];
  settlements: Settlement[];
  ended: { order: Order; at: string; status: string; why: string }[];
  realised: number;
  charges: number;
  dividends: number;
  notices: { at: string; key: string; text: string }[];
  marks: { at: string; equity: number; benchmark: number | null }[];
  placed: { at: string; order: Order }[];
};

/** The account the events add up to, taken in the order they happened; undefined before one is opened. */
export function accountOf(events: readonly Event[]): Account | undefined {
  const opened = events.find((event) => event.kind === "opened");
  if (opened?.kind !== "opened") return undefined;
  const account: Account = {
    openedAt: opened.at,
    startingCash: opened.cash,
    cash: opened.cash,
    limits: { ...DEFAULT_LIMITS, ...opened.limits },
    positions: new Map(),
    open: [],
    trades: [],
    settlements: [],
    ended: [],
    realised: 0,
    charges: 0,
    dividends: 0,
    notices: [],
    marks: [],
    placed: [],
  };
  const orders = new Map<string, Order & { at: string }>();
  // A fill found later can have happened before something already written; equal times keep their order.
  const ordered = events
    .map((event, i) => ({ event, i, time: Date.parse(event.at) }))
    .sort((a, b) => a.time - b.time || a.i - b.i);
  for (const { event } of ordered) {
    switch (event.kind) {
      case "opened":
        break;
      case "limits":
        account.limits = { ...DEFAULT_LIMITS, ...event.limits };
        break;
      case "placed":
        orders.set(event.order.id, { ...event.order, at: event.at });
        account.placed.push({ at: event.at, order: event.order });
        break;
      case "filled": {
        const order = orders.get(event.order);
        if (!order) break;
        orders.delete(event.order);
        const { key, side, quantity } = order;
        const held = account.positions.get(key) ?? { key, quantity: 0, average: 0 };
        const value = event.price * quantity;
        const signed = side === "BUY" ? quantity : -quantity;
        const total = held.quantity + signed;
        let gain: number | null = null;
        if (held.quantity * signed < 0) {
          // Against what is held: that much of it is closed.
          gain = (event.price - held.average) * -signed;
          account.realised += gain;
          if (total) account.positions.set(key, { ...held, quantity: total });
          else account.positions.delete(key);
        } else {
          const average = (held.average * Math.abs(held.quantity) + value) / Math.abs(total);
          account.positions.set(key, { key, quantity: total, average });
        }
        account.cash -= event.price * signed + event.charges;
        account.charges += event.charges;
        account.trades.push({
          at: event.at,
          key,
          side,
          quantity,
          price: event.price,
          charges: event.charges,
          gain,
          order,
        });
        break;
      }
      case "closed": {
        const order = orders.get(event.order);
        if (!order) break;
        orders.delete(event.order);
        account.ended.push({ order, at: event.at, status: event.status, why: event.why });
        break;
      }
      case "split": {
        const held = account.positions.get(event.key);
        if (!held) break;
        // A fraction of a share is paid out in cash, at what it cost.
        const exact = held.quantity * event.ratio;
        const whole = Math.floor(exact + 1e-9);
        const average = held.average / event.ratio;
        account.cash += (exact - whole) * average;
        account.positions.set(event.key, { key: event.key, quantity: whole, average });
        break;
      }
      case "dividend": {
        const paid = (account.positions.get(event.key)?.quantity ?? 0) * event.perShare;
        account.cash += paid;
        account.dividends += paid;
        break;
      }
      case "settled": {
        const held = account.positions.get(event.key);
        if (!held) break;
        const { quantity, average } = held;
        const gain = (event.value - average) * quantity;
        account.positions.delete(event.key);
        account.cash += event.value * quantity - event.charges;
        account.realised += gain;
        account.charges += event.charges;
        account.settlements.push({
          at: event.at,
          key: event.key,
          quantity,
          value: event.value,
          charges: event.charges,
          gain,
        });
        break;
      }
      case "notice":
        account.notices.push(event);
        break;
      case "mark":
        account.marks.push(event);
        break;
    }
  }
  account.open = [...orders.values()];
  return account;
}
