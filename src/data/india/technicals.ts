// SPDX-License-Identifier: Apache-2.0
/** The technicals tool's indicators worked out from daily bars, by the definitions that tool states. */
import { indicatorsOf, type Values } from "../../compute/indicators.js";
import type { DailyBars, TechnicalsAnswer } from "../capabilities.js";

type Session = { date: string; high: number; low: number; close: number; volume: number | null };

const last = (values: Values | undefined): number | null => values?.at(-1) ?? null;
const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const against = (a: number | null, b: number | null) =>
  a === null || b === null ? null : a >= b ? "above" : "below";

/** An EMA seeded with the simple mean of its first n values; null when there are fewer. */
function ema(values: readonly number[], n: number): number | null {
  if (values.length < n) return null;
  let level = mean(values.slice(0, n));
  for (const value of values.slice(n)) level += (value - level) * (2 / (n + 1));
  return level;
}

/** The KDJ stochastic: %K and %D smoothed by thirds from 50 over the 9-session range. */
function kdj(sessions: readonly Session[], n = 9): { k: number; d: number } | null {
  if (sessions.length < n) return null;
  let k = 50;
  let d = 50;
  for (let i = n - 1; i < sessions.length; i++) {
    const window = sessions.slice(i - n + 1, i + 1);
    const low = Math.min(...window.map((s) => s.low));
    const high = Math.max(...window.map((s) => s.high));
    const raw = high === low ? 50 : (((sessions[i] as Session).close - low) / (high - low)) * 100;
    k = (2 * k + raw) / 3;
    d = (2 * d + k) / 3;
  }
  return { k, d };
}

const typical = (s: Session) => (s.high + s.low + s.close) / 3;

function cci(sessions: readonly Session[], n = 14): number | null {
  if (sessions.length < n) return null;
  const prices = sessions.slice(-n).map(typical);
  const average = mean(prices);
  const deviation = mean(prices.map((price) => Math.abs(price - average)));
  return deviation === 0 ? null : ((prices.at(-1) as number) - average) / (0.015 * deviation);
}

function mfi(sessions: readonly (Session & { volume: number })[], n = 14): number | null {
  if (sessions.length <= n) return null;
  let up = 0;
  let down = 0;
  const window = sessions.slice(-n - 1);
  for (let i = 1; i < window.length; i++) {
    const [before, now] = [window[i - 1], window[i]] as [(typeof window)[0], (typeof window)[0]];
    const flow = typical(now) * now.volume;
    if (typical(now) > typical(before)) up += flow;
    else if (typical(now) < typical(before)) down += flow;
  }
  return up + down === 0 ? null : (100 * up) / (up + down);
}

export function technicalsOf(answer: DailyBars): TechnicalsAnswer {
  const missing: { date: string; reason: string }[] = [];
  const sessions = answer.bars.flatMap((bar): Session[] => {
    const { high, low, close } = bar;
    if (typeof close !== "number" || typeof high !== "number" || typeof low !== "number") {
      missing.push({ date: bar.date, reason: "no full price range" });
      return [];
    }
    return [{ date: bar.date, high, low, close, volume: bar.volume ?? null }];
  });
  const closes = sessions.map((s) => s.close);
  const { columns } = indicatorsOf(
    {
      dates: sessions.map((s) => s.date),
      highs: sessions.map((s) => s.high),
      lows: sessions.map((s) => s.low),
      closes,
    },
    [
      { name: "sma", periods: [50, 200] },
      { name: "sma", periods: [50] },
      { name: "ema", periods: [10, 50] },
      { name: "rsi" },
      { name: "macd" },
      { name: "bollinger" },
      { name: "atr" },
      { name: "atr", periods: [5] },
      { name: "adx" },
    ],
    0,
  );
  const column = (name: string) => last(columns[name]);
  const close = closes.at(-1) ?? null;
  const sma50 = column("sma_50");
  const sma200 = column("sma_200");
  // The volume indicators need a volume for every recent session.
  const traded = sessions.flatMap((s) => (s.volume ? [{ ...s, volume: s.volume }] : []));
  const volume = traded.length > 0 && traded.length >= sessions.length * 0.95;
  const volumes = traded.map((s) => s.volume);
  const slow = volume ? ema(volumes, 26) : null;
  const fast = volume ? ema(volumes, 12) : null;
  const month = traded.slice(-20);
  const z = closes.slice(-75);
  const spread = z.length === 75 ? Math.sqrt(mean(z.map((value) => (value - mean(z)) ** 2))) : 0;
  const stochastic = kdj(sessions);
  const before = closes.at(-2);
  return {
    ...(answer.instrument ? { instrument: answer.instrument } : {}),
    through: sessions.at(-1)?.date ?? null,
    last_value: { value: close, date: sessions.at(-1)?.date ?? null },
    window: {
      bars: sessions.length,
      missing,
      settled_through: answer.bars.filter((bar) => bar.revision === "final").at(-1)?.date ?? null,
    },
    price_basis: answer.price_basis,
    volume_available: volume,
    rsi: column("rsi_14"),
    macd: column("macd_12_26_9"),
    macd_signal: column("macd_signal_12_26_9"),
    macd_histogram: column("macd_histogram_12_26_9"),
    sma_50: sma50,
    sma_200: sma200,
    ema_10: column("ema_10"),
    ema_50: column("ema_50"),
    bb_upper: column("bb_upper_20"),
    bb_middle: column("bb_middle_20"),
    bb_lower: column("bb_lower_20"),
    atr: column("atr_14"),
    atr_5: column("atr_5"),
    adx: column("adx_14"),
    stochastic_k: stochastic?.k ?? null,
    stochastic_d: stochastic?.d ?? null,
    cci: cci(sessions),
    z_score_75: close !== null && spread > 0 ? (close - mean(z)) / spread : null,
    roc: close !== null && before ? (close / before - 1) * 100 : null,
    mfi: volume ? mfi(traded) : null,
    vwma:
      volume && month.length === 20
        ? month.reduce((sum, s) => sum + s.close * s.volume, 0) / month.reduce((sum, s) => sum + s.volume, 0)
        : null,
    pvo: fast !== null && slow ? ((fast - slow) / slow) * 100 : null,
    price_vs_sma50: against(close, sma50),
    price_vs_sma200: against(close, sma200),
    sma50_vs_sma200: against(sma50, sma200),
  };
}
