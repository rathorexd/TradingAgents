// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The live screen of options: the paper account's option positions leg by leg as their ticks come, where each
 * stands against the levels it is closed at, and the chain of one underlying around the money.
 */
import { type Contract, contractKey, shortDay } from "../contracts/option.js";
import { type Cell, rowOf } from "../intraday/screen.js";

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const GREEN = "32";
const RED = "31";
const DIM = "2";
const BOLD = "1";
const LIT_MS = 800;
const clockOf = (t: number) => new Date(t + IST_MS).toISOString().slice(11, 19);
const rupees = (value: number) =>
  `${value < 0 ? "-" : "+"}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
const price = (value: number | undefined) => (value ? value.toFixed(2) : "-");
const percent = (value: number | undefined, digits = 2) =>
  value === undefined ? "-" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(digits)}%`;
const short = (value: number | undefined) =>
  value === undefined
    ? "-"
    : value >= 1e7
      ? `${(value / 1e7).toFixed(2)}cr`
      : value >= 1e5
        ? `${(value / 1e5).toFixed(2)}L`
        : value.toLocaleString("en-IN");

/** The last known of one instrument: an option, or what options are written on. */
export type Mark = {
  price: number;
  /** +1 or -1: which way the last change of price went, and when the screen saw it. */
  way: number;
  movedAt: number;
  close?: number | undefined;
  bid?: number | undefined;
  ask?: number | undefined;
  iv?: number | undefined;
  delta?: number | undefined;
  oi?: number | undefined;
};

/** The last of every instrument watched, by our own names: NFO:NIFTY-05JAN27-24600-CE, NIFTY. */
export class OptionTape {
  readonly marks = new Map<string, Mark>();
  ticks = 0;
  /** When the newest tick came. */
  latest = 0;

  add(name: string, tick: Omit<Mark, "way" | "movedAt">, now: number) {
    this.ticks++;
    this.latest = now;
    const before = this.marks.get(name);
    const moved = before !== undefined && tick.price !== before.price && tick.price > 0;
    this.marks.set(name, {
      price: tick.price || before?.price || 0,
      way: moved ? (tick.price > before.price ? 1 : -1) : (before?.way ?? 0),
      movedAt: moved ? now : (before?.movedAt ?? 0),
      close: tick.close || before?.close,
      bid: tick.bid || before?.bid,
      ask: tick.ask || before?.ask,
      iv: tick.iv || before?.iv,
      delta: tick.delta ?? before?.delta,
      oi: tick.oi ?? before?.oi,
    });
  }
}

/** The options held on one underlying for one expiry, and the gain and the loss they are closed at. */
export type HeldGroup = {
  underlying: string;
  expiry: string;
  legs: { key: string; contract: Contract; quantity: number; average: number }[];
  target: number | null;
  stop: number | null;
};
export type ChainOf = { underlying: string; expiry: string; strikes: readonly number[] };

/** The ${"`"}count${"`"} of ${"`"}strikes${"`"} nearest ${"`"}spot${"`"}, lowest first. */
export function near(strikes: readonly number[], spot: number, count: number): number[] {
  return [...strikes]
    .sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot))
    .slice(0, count)
    .sort((a, b) => a - b);
}

export function optionFrame(view: {
  now: number;
  tape: OptionTape;
  groups: readonly HeldGroup[];
  chain: ChainOf | null;
  /** How many strikes of the chain at most. */
  strikes: number;
  connections: number;
  following: boolean;
  rows: number;
  columns: number;
  colour: boolean;
}): string[] {
  const { tape, now, columns, colour } = view;
  const row = (cells: readonly Cell[]) => rowOf(cells, columns, colour);
  const lit = (mark: Mark | undefined): string | undefined => {
    const way = !mark?.way ? undefined : mark.way > 0 ? GREEN : RED;
    return way && view.following && now - (mark?.movedAt ?? 0) < LIT_MS ? `7;${way}` : way;
  };
  const spotOf = (underlying: string): Cell[] => {
    const mark = tape.marks.get(underlying);
    const moved = mark?.close ? mark.price / mark.close - 1 : undefined;
    return [
      ["   at "],
      [price(mark?.price), lit(mark)],
      [` ${percent(moved)}`, moved === undefined ? DIM : moved >= 0 ? GREEN : RED],
    ];
  };
  const age = (now - tape.latest) / 1000;
  const lines = [
    row([
      [`OPTIONS  ${clockOf(now)}`, BOLD],
      [`   ${tape.ticks.toLocaleString("en-IN")} ticks   `],
      !view.following
        ? ["the prices of the moment, printed once", DIM]
        : tape.latest
          ? [`last tick ${age.toFixed(1)}s ago`, age > 15 ? RED : GREEN]
          : ["waiting for the first prices", RED],
      view.connections > 1 ? [`   connected ${view.connections} times`, DIM] : [""],
      ["   paper account: virtual money", DIM],
    ]),
    "",
  ];
  if (!view.groups.length) lines.push(row([["The paper account holds no options.", DIM]]), "");
  else {
    lines.push(
      row([["POSITIONS IN THE PAPER ACCOUNT", BOLD]]),
      row([
        [
          `  ${"LEG".padEnd(26)}${"UNITS".padStart(7)}${"PAID".padStart(10)}${"LAST".padStart(10)}${"BID".padStart(10)}${"ASK".padStart(10)}${"IV".padStart(8)}${"DELTA".padStart(7)}${"GAIN".padStart(11)}`,
          DIM,
        ],
      ]),
    );
    let all = 0;
    for (const group of view.groups) {
      let gain = 0;
      let delta = 0;
      let priced = true;
      const legs = group.legs.map((leg) => {
        const mark = tape.marks.get(leg.key);
        if (!mark?.price) priced = false;
        const made = mark?.price ? (mark.price - leg.average) * leg.quantity : 0;
        gain += made;
        delta += (mark?.delta ?? 0) * leg.quantity;
        return row([
          [
            `  ${`${leg.quantity > 0 ? "BOUGHT" : "SOLD"} ${leg.contract.strike} ${leg.contract.kind === "CE" ? "call" : "put"}`.padEnd(26)}`,
          ],
          [String(Math.abs(leg.quantity)).padStart(7)],
          [price(leg.average).padStart(10), DIM],
          [price(mark?.price).padStart(10), lit(mark)],
          [price(mark?.bid).padStart(10)],
          [price(mark?.ask).padStart(10)],
          [(mark?.iv ? `${(mark.iv * 100).toFixed(1)}%` : "-").padStart(8), DIM],
          [(mark?.delta === undefined ? "-" : mark.delta.toFixed(2)).padStart(7), DIM],
          [(mark?.price ? rupees(made) : "-").padStart(11), made < 0 ? RED : GREEN],
        ]);
      });
      all += gain;
      // How far the gain has gone towards the level the watcher closes the position at.
      const towards =
        gain >= 0
          ? group.target && group.target > 0
            ? `${Math.round((gain / group.target) * 100)}% of the way to its target`
            : ""
          : group.stop && group.stop < 0
            ? `${Math.round((gain / group.stop) * 100)}% of the way to its stop`
            : "";
      lines.push(
        row([
          [`${group.underlying} ${shortDay(group.expiry)}`, BOLD],
          ...spotOf(group.underlying),
          ["   now "],
          priced ? [rupees(gain), gain < 0 ? RED : GREEN] : ["waiting for prices", DIM],
          group.target !== null && group.stop !== null
            ? [`   closed by the watcher at ${rupees(group.target)} or ${rupees(group.stop)}`]
            : ["   not closed by the watcher: its loss has no limit", RED],
          towards ? [` (${towards})`, DIM] : [""],
          [`   delta ${delta >= 0 ? "+" : ""}${delta.toFixed(0)} shares`, DIM],
        ]),
        ...legs,
      );
    }
    lines.push(
      row([
        ["All option positions now: "],
        [rupees(all), all < 0 ? RED : GREEN],
        [" before the charges of closing them", DIM],
      ]),
      "",
    );
  }
  const { chain } = view;
  if (chain) {
    const spot = tape.marks.get(chain.underlying)?.price;
    // Calendar days, by the date in India.
    const today = new Date(now + IST_MS).toISOString().slice(0, 10);
    const days = Math.max(0, Math.round((Date.parse(chain.expiry) - Date.parse(today)) / DAY_MS));
    const mark = (strike: number, kind: Contract["kind"]) =>
      tape.marks.get(contractKey({ underlying: chain.underlying, expiry: chain.expiry, strike, kind }));
    const middle = spot ? near(chain.strikes, spot, 1)[0] : undefined;
    const both =
      middle === undefined ? 0 : (mark(middle, "CE")?.price ?? 0) + (mark(middle, "PE")?.price ?? 0);
    lines.push(
      row([
        [`CHAIN  ${chain.underlying} ${shortDay(chain.expiry)}`, BOLD],
        ...spotOf(chain.underlying),
        [`   ${days} day${days === 1 ? "" : "s"} to expiry`],
        both && spot && middle !== undefined
          ? [
              `   call and put at ${middle} together ${both.toFixed(2)} (${((both / spot) * 100).toFixed(2)}% of the price)`,
            ]
          : [""],
      ]),
      row([
        [
          `${"OPEN INT".padStart(9)}${"IV".padStart(8)}${"DELTA".padStart(7)}${"BID".padStart(10)}${"ASK".padStart(10)}${"CALL".padStart(10)}  ${"STRIKE".padStart(8)}  ${"PUT".padStart(10)}${"BID".padStart(10)}${"ASK".padStart(10)}${"DELTA".padStart(7)}${"IV".padStart(8)}${"OPEN INT".padStart(9)}`,
          DIM,
        ],
      ]),
    );
    const room = Math.max(3, Math.min(view.strikes, view.rows - lines.length - 2));
    for (const strike of spot ? near(chain.strikes, spot, room) : []) {
      const [call, put] = [mark(strike, "CE"), mark(strike, "PE")];
      const iv = (one: Mark | undefined) => (one?.iv ? `${(one.iv * 100).toFixed(1)}%` : "-").padStart(8);
      const delta = (one: Mark | undefined) =>
        (one?.delta === undefined ? "-" : one.delta.toFixed(2)).padStart(7);
      lines.push(
        row([
          [short(call?.oi).padStart(9), DIM],
          [iv(call), DIM],
          [delta(call), DIM],
          [price(call?.bid).padStart(10)],
          [price(call?.ask).padStart(10)],
          [price(call?.price).padStart(10), lit(call)],
          [`  ${String(strike).padStart(8)}  `, strike === middle ? `7;${BOLD}` : BOLD],
          [price(put?.price).padStart(10), lit(put)],
          [price(put?.bid).padStart(10)],
          [price(put?.ask).padStart(10)],
          [delta(put), DIM],
          [iv(put), DIM],
          [short(put?.oi).padStart(9), DIM],
        ]),
      );
    }
    if (!spot) lines.push(row([["waiting for the price of the underlying", DIM]]));
  }
  if (view.following)
    lines.push(row([["Ctrl-C leaves this screen; nothing in the account is touched by it.", DIM]]));
  return lines;
}
