// SPDX-License-Identifier: Apache-2.0
/** The paper account in words: for the terminal, and for the agent that asks. */

import type { Order } from "./book.js";
import type { View } from "./broker.js";

const money = (value: number) =>
  `${value < 0 ? "-" : ""}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
const price = (value: number) =>
  `₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const percent = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
const name = (key: string) => key.replace(/^(XNSE|NFO):/, "").replace(/^XBOM:/, "BSE:");
const when = (at: string) =>
  new Date(Date.parse(at) + 5.5 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");

export function orderLine(order: Order): string {
  const at =
    order.type === "MARKET"
      ? "at the market"
      : `${order.type === "STOP" ? "stop" : "limit"} ${price(order.price ?? 0)}`;
  const levels = [
    order.protect?.stop !== undefined ? `stop ${price(order.protect.stop)}` : "",
    order.protect?.target !== undefined ? `target ${price(order.protect.target)}` : "",
  ].filter(Boolean);
  const size = order.lot ? `${order.quantity / order.lot} lot (${order.quantity})` : order.quantity;
  return `${order.id}  ${order.side} ${size} ${name(order.key)} ${at}, ${order.validity === "DAY" ? "for the day" : "until cancelled"}${levels.length ? `, then ${levels.join(" and ")}` : ""}${order.group ? ` [${order.group}]` : ""}`;
}

/** The deepest fall of the account's value from an earlier high, over its marks and now. */
export function deepestFall(values: readonly number[]): number {
  let high = 0;
  let worst = 0;
  for (const value of values) {
    high = Math.max(high, value);
    if (high) worst = Math.min(worst, value / high - 1);
  }
  return worst * 100;
}

export function accountText(view: View): string {
  const { account, holdings, equity, available, benchmark, session } = view;
  const change = (equity / account.startingCash - 1) * 100;
  const start = account.marks.find((mark) => mark.benchmark !== null)?.benchmark;
  const index = start && benchmark ? (benchmark / start - 1) * 100 : undefined;
  const closed = [...account.trades.filter((trade) => trade.gain !== null), ...account.settlements];
  const won = closed.filter((trade) => (trade.gain ?? 0) > 0).length;
  const fall = deepestFall([account.startingCash, ...account.marks.map((mark) => mark.equity), equity]);
  const lines = [
    "PAPER ACCOUNT (virtual money)",
    `Value ${money(equity)}  (${percent(change)} since ${when(account.openedAt).slice(0, 10)}${index === undefined ? "" : `; NIFTY 50 ${percent(index)}`})`,
    `Cash ${money(account.cash)}, of which ${money(available)} is free to use`,
    ...(view.margin || view.optionRisk
      ? [
          `Options: ${money(view.optionRisk)} can still be lost at worst; ${money(view.margin)} of cash is set aside for those sold`,
        ]
      : []),
    `Realised ${money(account.realised)}, charges ${money(account.charges)}, dividends ${money(account.dividends)}`,
    `Deepest fall ${percent(fall)}${closed.length ? `; ${won} of ${closed.length} closed at a gain` : ""}`,
    session.open ? "The market is open." : `The market is closed; next session ${session.date}.`,
  ];
  if (view.news.length) lines.push("", "Since last time:", ...view.news.map((line) => `  ${line}`));
  lines.push("", holdings.length ? "Holdings:" : "No holdings.");
  for (const one of holdings)
    lines.push(
      `  ${name(one.key)}  ${one.quantity} at ${price(one.average)}, now ${one.price === null ? "no price (valued at cost)" : price(one.price)}  ${money(one.gain)} (${percent((one.gain / Math.abs(one.average * one.quantity)) * 100)}), ${((one.value / equity) * 100).toFixed(1)}% of the account`,
    );
  if (account.open.length)
    lines.push("", "Open orders:", ...account.open.map((order) => `  ${orderLine(order)}`));
  const { position, dailyLoss, options, orders } = account.limits;
  lines.push(
    "",
    `Limits: ${position}% in one share, ${options}% at risk in options, no buying after a ${dailyLoss}% daily loss, ${orders} orders a day.`,
  );
  return lines.join("\n");
}

export function tradesText(view: View): string {
  const { trades, ended, settlements } = view.account;
  if (!trades.length && !ended.length) return "No trades yet.";
  return [
    trades.length ? "Trades (times in India):" : "No trades yet.",
    ...trades.map(
      (one) =>
        `  ${when(one.at)}  ${one.side} ${one.quantity} ${name(one.key)} at ${price(one.price)}, charges ${price(one.charges)}${one.gain === null ? "" : `, ${money(one.gain)} before charges`}${one.order.reason ? `  (${one.order.reason})` : ""}  [${one.order.id}, by ${one.order.by}]`,
    ),
    ...(settlements.length
      ? [
          "",
          "Options that expired:",
          ...settlements.map(
            (one) =>
              `  ${when(one.at)}  ${one.quantity} ${name(one.key)} worth ${price(one.value)} a unit, ${money(one.gain)} before charges`,
          ),
        ]
      : []),
    ...(ended.length
      ? [
          "",
          "Orders not filled:",
          ...ended.map(
            (one) => `  ${when(one.at)}  ${one.order.id} ${name(one.order.key)} ${one.status}: ${one.why}`,
          ),
        ]
      : []),
  ].join("\n");
}
