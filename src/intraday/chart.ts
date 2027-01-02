// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * A session's candles drawn in the terminal: one-minute candles gathered into candles of any length, with the
 * day's average price by volume, the volume under them and the hours along the bottom.
 */
import type { Minute } from "../data/india/upstox.js";

const IST_MS = 5.5 * 3_600_000;
const BLOCKS = " ▁▂▃▄▅▆▇█";
const paint = (code: string, text: string, colour: boolean) =>
  colour ? `\x1b[${code}m${text}\x1b[0m` : text;
const clockOf = (t: number) => new Date(t + IST_MS).toISOString().slice(11, 16);

export type Candle = Minute & { average: number | undefined };

/** `minutes` gathered into candles of `length` minutes, each with the day's average price by volume up to it. */
export function candlesOf(minutes: readonly Minute[], length: number): Candle[] {
  const out: Candle[] = [];
  let [value, traded] = [0, 0];
  for (const bar of minutes) {
    value += ((bar.high + bar.low + bar.close) / 3) * bar.volume;
    traded += bar.volume;
    const start = Math.floor((bar.t + IST_MS) / (length * 60_000)) * length * 60_000 - IST_MS;
    const last = out[out.length - 1];
    const average = traded ? value / traded : undefined;
    if (last && last.t === start) {
      last.high = Math.max(last.high, bar.high);
      last.low = Math.min(last.low, bar.low);
      last.close = bar.close;
      last.volume += bar.volume;
      last.average = average;
    } else out.push({ ...bar, t: start, average });
  }
  return out;
}

/** The chart as lines for a window of `rows` by `columns`; `price` is the price of the moment, when known. */
export function candleChart(view: {
  title: string;
  minutes: readonly Minute[];
  length: number;
  price?: number | undefined;
  close?: number | undefined;
  note?: string;
  rows: number;
  columns: number;
  colour: boolean;
}): string[] {
  const { colour } = view;
  const all = candlesOf(view.minutes, view.length);
  if (!all.length) return [`${view.title}: no candles yet today.`];
  const AXIS = 10;
  // A candle and a gap when the window has room for them, a candle alone otherwise.
  const width = all.length * 2 <= view.columns - AXIS ? 2 : 1;
  const shown = all.slice(-Math.max(1, Math.floor((view.columns - AXIS) / width)));
  const last = shown[shown.length - 1] as Candle;
  const price = view.price ?? last.close;
  const volumes = shown.some((one) => one.volume > 0);
  const rows = Math.max(6, view.rows - 4 - (volumes ? 3 : 0) - (view.note ? 1 : 0));
  const top = Math.max(price, ...shown.map((one) => one.high));
  const bottom = Math.min(price, ...shown.map((one) => one.low));
  const step = (top - bottom || 1) / (rows - 1);
  const rowOf = (value: number) => Math.round((top - value) / step);
  const digits = top >= 1000 ? 1 : 2;
  const first = all[0] as Candle;
  const from = view.close ?? first.open;
  const moved = price / from - 1;
  const lines = [
    `${paint("1", view.title, colour)}  ${price.toFixed(2)}  ${paint(moved >= 0 ? "32" : "31", `${moved >= 0 ? "+" : ""}${(moved * 100).toFixed(2)}%`, colour)} ${view.close ? "on yesterday's close" : "on the open"}   high ${Math.max(...all.map((one) => one.high)).toFixed(2)}  low ${Math.min(...all.map((one) => one.low)).toFixed(2)}${last.average ? `  average ${last.average.toFixed(2)}` : ""}   ${view.length}-minute candles, ${clockOf(shown[0]?.t ?? 0)} to ${clockOf(last.t)}`,
  ];
  for (let row = 0; row < rows; row++) {
    let line = "";
    for (const one of shown) {
      const code = one.close >= one.open ? "32" : "31";
      const [bodyTop, bodyBottom] = [
        rowOf(Math.max(one.open, one.close)),
        rowOf(Math.min(one.open, one.close)),
      ];
      const cell =
        row >= bodyTop && row <= bodyBottom
          ? paint(code, "█", colour)
          : row >= rowOf(one.high) && row <= rowOf(one.low)
            ? paint(code, "│", colour)
            : one.average !== undefined && rowOf(one.average) === row
              ? paint("33", "·", colour)
              : " ";
      line +=
        cell + (width === 2 ? (cell === " " || !cell.includes("·") ? " " : paint("33", "·", colour)) : "");
    }
    const mark = rowOf(price) === row;
    const label = (top - row * step).toFixed(digits).padStart(AXIS - 1);
    lines.push(
      `${line}${mark ? paint("1", `◄${price.toFixed(digits).padStart(AXIS - 2)}`, colour) : ` ${label}`}`,
    );
  }
  if (volumes) {
    const most = Math.max(...shown.map((one) => one.volume));
    for (let row = 2; row >= 0; row--) {
      let line = "";
      for (const one of shown) {
        const eighths = Math.round((one.volume / most) * 24) - row * 8;
        line +=
          paint("2", BLOCKS[Math.max(0, Math.min(8, eighths))] as string, colour) + (width === 2 ? " " : "");
      }
      lines.push(`${line}${row === 2 ? " volume" : ""}`);
    }
  }
  // The hours along the bottom, where a candle starts one.
  let axis = "";
  shown.forEach((one, i) => {
    const at = clockOf(one.t);
    if (at.endsWith(":00") || (i === 0 && shown.length > 12)) {
      const place = i * width;
      if (axis.length <= place) axis = axis.padEnd(place) + at;
    }
  });
  lines.push(paint("2", axis, colour));
  lines.push(
    paint(
      "2",
      `green rose, red fell; dots: the day's average price by volume; ◄ the price now${view.note ? "" : ". Ctrl+C leaves."}`,
      colour,
    ),
  );
  if (view.note) lines.push(paint("2", view.note, colour));
  return lines;
}
