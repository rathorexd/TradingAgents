// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** A share's daily candles drawn in the terminal, with its averages, its candlestick patterns and the rules' signals. */
import { candlesAt } from "./candles.js";
import { type Prices, RULES, sma } from "./rules.js";

const ROWS = 22;
const paint = (code: number, text: string, colour: boolean) =>
  colour ? `\x1b[${code}m${text}\x1b[0m` : text;

/** The last `sessions` of `p` as a candle chart; green rose, red fell. */
export function chartText(p: Prices, sessions: number, colour: boolean): string {
  const end = p.dates.length;
  const start = Math.max(0, end - sessions);
  if (end - start < 2) return `There are too few prices of ${p.symbol} to draw.`;
  const [fast, slow] = [sma(p.close, 50), sma(p.close, 200)];
  const span = Array.from({ length: end - start }, (_, k) => start + k);
  const top = Math.max(...span.map((i) => p.high[i] as number));
  const bottom = Math.min(...span.map((i) => p.low[i] as number));
  const step = (top - bottom || 1) / (ROWS - 1);
  const rowOf = (price: number) => Math.round((top - price) / step);
  const readings = RULES.map((rule) => ({ id: rule.id, reading: rule.read(p) }));

  const lines: string[] = [];
  for (let row = 0; row < ROWS; row++) {
    let line = "";
    for (const i of span) {
      const [open, high, low, close] = [p.open[i], p.high[i], p.low[i], p.close[i]] as [
        number,
        number,
        number,
        number,
      ];
      const code = close >= open ? 32 : 31;
      const [bodyTop, bodyBottom] = [rowOf(Math.max(open, close)), rowOf(Math.min(open, close))];
      const [f, s] = [fast[i], slow[i]];
      if (row >= bodyTop && row <= bodyBottom) line += paint(code, "█", colour);
      else if (row >= rowOf(high) && row <= rowOf(low)) line += paint(code, "│", colour);
      else if (f && rowOf(f) === row) line += paint(33, "·", colour);
      else if (s && rowOf(s) === row) line += paint(36, "-", colour);
      else line += " ";
    }
    lines.push(`${line} ${(top - row * step).toFixed(top >= 1000 ? 0 : 1).padStart(8)}`);
  }
  // Under the candles: the patterns, and the sessions on which a rule said to buy.
  let [patterns, signals, months] = ["", "", ""];
  const notes: string[] = [];
  for (const i of span) {
    const found = candlesAt(p, i);
    patterns += found.bullish.length
      ? paint(32, "▲", colour)
      : found.bearish.length
        ? paint(31, "▼", colour)
        : " ";
    const said = readings.filter((one) => one.reading.entry(i)).map((one) => one.id);
    signals += said.length ? "B" : " ";
    const date = p.dates[i] as string;
    const first = i === start || date.slice(0, 7) !== (p.dates[i - 1] as string).slice(0, 7);
    if (first && months.length <= i - start) months = months.padEnd(i - start) + date.slice(2, 7);
    if (i >= end - 10 && (found.bullish.length || found.bearish.length || said.length))
      notes.push(
        `  ${date}  close ${(p.close[i] as number).toFixed(2)}  ${[...found.bullish.map((name) => `bullish: ${name}`), ...found.bearish.map((name) => `bearish: ${name}`), ...said.map((id) => `BUY signal of ${id}`)].join("; ")}`,
      );
  }
  const last = end - 1;
  const against = (line: (number | null)[], name: string) => {
    const level = line[last];
    return level
      ? `${(p.close[last] as number) > level ? "above" : "below"} its ${name} average ${level.toFixed(2)}`
      : null;
  };
  return [
    `${p.symbol}  ${p.dates[start]} to ${p.dates[last]}, daily candles; last close ${(p.close[last] as number).toFixed(2)}, ${[against(fast, "50-day"), against(slow, "200-day")].filter(Boolean).join(", ")}`,
    "",
    ...lines,
    patterns,
    signals,
    months,
    "",
    "█ body, │ wick (green rose, red fell); · 50-day average, - 200-day average; ▲ bullish pattern, ▼ bearish pattern; B a rule's buy signal",
    notes.length ? "The last ten sessions:" : "The last ten sessions made no pattern and no signal.",
    ...notes,
  ].join("\n");
}
