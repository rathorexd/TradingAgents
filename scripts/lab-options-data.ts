// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Reads from Upstox the one-minute prices of expired option contracts near the money, for the options lab:
 * bun scripts/lab-options-data.ts NIFTY [days=9] [width=4] [step=100]. One file an expiry in ~/.cache/ta-lab/options/<NAME>;
 * an expiry already there is passed over, so it can be stopped and started again.
 */
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Upstox } from "../src/data/india/upstox.js";

const [name = "NIFTY", ...rest] = process.argv.slice(2);
const option = (word: string, otherwise: number) =>
  Number(rest.find((one) => one.startsWith(`${word}=`))?.split("=")[1] ?? otherwise);
const DAYS = option("days", 9);
const WIDTH = option("width", 4);
const STEP = option("step", 100);
const INTERVAL = rest.includes("daily") ? "day" : "1minute";
const up = new Upstox({ home: join(homedir(), ".tauric", "tradingagents") });
const out = join(homedir(), ".cache", "ta-lab", "options", name);
await fs.mkdir(out, { recursive: true });
const key = name === "SENSEX" ? "BSE_INDEX|SENSEX" : await up.keyOf(name);
if (!key) throw new Error(`Upstox lists no ${name}`);
const DAY_MS = 86_400_000;
// Upstox allows 2,000 requests in any half hour: a little over one a second, leaving room for the watcher.
const gap = 1100;
let last = 0;
/** One request at a time; after a refusal for asking too fast, a wait and a slower pace. */
async function ask<T>(path: string): Promise<T> {
  for (let tries = 0; ; tries++) {
    const wait = last + gap - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = Date.now();
    try {
      return await up.get<T>(path);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (tries >= 14) throw error;
      const fast = /429|Too Many|UDAPI10005/i.test(text);
      console.log(`  ${text.slice(0, 120)}; waiting ${fast ? 300 : 10}s`);
      await new Promise((resolve) => setTimeout(resolve, fast ? 300_000 : 10_000));
    }
  }
}
type Listed = { instrument_key: string; strike_price: number; instrument_type: string; lot_size: number };
type Candle = [string, number, number, number, number, number, number];
const expiries = await ask<string[]>(
  `/v2/expired-instruments/expiries?instrument_key=${encodeURIComponent(key)}`,
);
const first = new Date(Date.parse(expiries[0] as string) - (DAYS + 5) * DAY_MS).toISOString().slice(0, 10);
const spot =
  (
    await ask<{ candles?: [string, number, number, number, number][] }>(
      `/v3/historical-candle/${encodeURIComponent(key)}/days/1/${expiries.at(-1)}/${first}`,
    )
  ).candles?.map(([at, , high, low]) => ({ day: at.slice(0, 10), high, low })) ?? [];
console.log(
  `${name}: ${expiries.length} expiries from ${expiries[0]} to ${expiries.at(-1)}; ${spot.length} days of the underlying`,
);
let asked = 0;
for (const expiry of [...expiries].reverse()) {
  const file = join(out, `${expiry}.json`);
  if (
    await fs.stat(file).then(
      () => true,
      () => false,
    )
  )
    continue;
  const from = new Date(Date.parse(expiry) - DAYS * DAY_MS).toISOString().slice(0, 10);
  const window = spot.filter((day) => day.day >= from && day.day <= expiry);
  if (!window.length) continue;
  const low = Math.min(...window.map((day) => day.low)) * (1 - WIDTH / 100);
  const high = Math.max(...window.map((day) => day.high)) * (1 + WIDTH / 100);
  const listed = await ask<Listed[]>(
    `/v2/expired-instruments/option/contract?instrument_key=${encodeURIComponent(key)}&expiry_date=${expiry}`,
  );
  const wanted = listed.filter(
    (one) => one.strike_price >= low && one.strike_price <= high && one.strike_price % STEP === 0,
  );
  const contracts: Record<string, number[][]> = {};
  for (const one of wanted) {
    const data = await ask<{ candles?: Candle[] }>(
      `/v2/expired-instruments/historical-candle/${encodeURIComponent(one.instrument_key)}/${INTERVAL}/${expiry}/${from}`,
    );
    asked++;
    // Minutes since 1970, high, low, close, volume, open interest; oldest first.
    contracts[`${one.strike_price}${one.instrument_type}`] = (data.candles ?? [])
      .map(([at, , high, low, close, volume, oi]) => [
        Math.round(Date.parse(at) / 60_000),
        high,
        low,
        close,
        volume,
        oi,
      ])
      .sort((a, b) => (a[0] as number) - (b[0] as number));
  }
  await fs.writeFile(
    file,
    JSON.stringify({ name, expiry, from, lot: wanted[0]?.lot_size ?? null, interval: INTERVAL, contracts }),
  );
  console.log(
    `${new Date().toISOString().slice(11, 19)} ${expiry}: ${wanted.length} contracts (${asked} asked so far, gap ${gap}ms)`,
  );
}
console.log("done");
