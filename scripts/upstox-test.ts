// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// A first look at what an Upstox access token can read: who it belongs to, live prices, an option chain and
// one-minute candles. Reads the token from the file the user wrote it to and never prints it. Reads only: no orders.
import { promises as fs } from "node:fs";

const path = `${process.env.TRADINGAGENTS_HOME ?? `${process.env.HOME}/.tauric/tradingagents`}/upstox.token`;
const token = (await fs.readFile(path, "utf8").catch(() => "")).trim();
if (!token) {
  console.log(`No token at ${path}. Save it there first (see the instructions).`);
  process.exit(1);
}
const get = async (name: string, url: string, show: (data: unknown) => string) => {
  const started = Date.now();
  try {
    const answer = await fetch(`https://api.upstox.com${url}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    const text = await answer.text();
    let body: { status?: string; data?: unknown; errors?: { errorCode?: string; message?: string }[] } = {};
    try {
      body = JSON.parse(text);
    } catch {}
    const took = `${Date.now() - started} ms`;
    if (!answer.ok || body.status !== "success") {
      const why =
        body.errors?.map((one) => `${one.errorCode}: ${one.message}`).join("; ") ?? text.slice(0, 200);
      console.log(`FAIL  ${name} (HTTP ${answer.status}, ${took}): ${why}`);
      return undefined;
    }
    console.log(`OK    ${name} (${took}): ${show(body.data)}`);
    return body.data;
  } catch (error) {
    console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
};
const q = encodeURIComponent;
await get("profile", "/v2/user/profile", (data) => {
  const d = data as { exchanges?: string[]; products?: string[]; is_active?: boolean };
  return `active ${d.is_active}, exchanges ${d.exchanges?.join(",")}, products ${d.products?.join(",")}`;
});
const keys = [
  "NSE_INDEX|Nifty 50",
  "NSE_INDEX|Nifty Bank",
  "NSE_INDEX|India VIX",
  "NSE_EQ|INE002A01018",
  "NSE_EQ|INE062A01020",
];
await get("last prices", `/v2/market-quote/ltp?instrument_key=${q(keys.join(","))}`, (data) =>
  Object.entries(data as Record<string, { last_price: number }>)
    .map(([key, one]) => `${key.split(":")[1] ?? key} ${one.last_price}`)
    .join(", "),
);
await get("full quote", `/v2/market-quote/quotes?instrument_key=${q("NSE_EQ|INE002A01018")}`, (data) => {
  const one = Object.values(
    data as Record<
      string,
      {
        last_price: number;
        volume: number;
        depth?: { buy?: { price: number }[]; sell?: { price: number }[] };
        timestamp?: string;
      }
    >,
  )[0];
  return `RELIANCE ${one?.last_price}, volume ${one?.volume}, bid ${one?.depth?.buy?.[0]?.price} ask ${one?.depth?.sell?.[0]?.price}, at ${one?.timestamp}`;
});
const contracts = (await get(
  "option contracts",
  `/v2/option/contract?instrument_key=${q("NSE_INDEX|Nifty 50")}`,
  (data) => {
    const list = data as { expiry: string }[];
    return `${list.length} NIFTY contracts, expiries ${[...new Set(list.map((one) => one.expiry))].sort().slice(0, 5).join(", ")}`;
  },
)) as { expiry: string }[] | undefined;
const expiry = contracts ? [...new Set(contracts.map((one) => one.expiry))].sort()[0] : undefined;
if (expiry)
  await get(
    `option chain ${expiry}`,
    `/v2/option/chain?instrument_key=${q("NSE_INDEX|Nifty 50")}&expiry_date=${expiry}`,
    (data) => {
      type Side = {
        market_data?: { ltp: number; oi: number; bid_price: number; ask_price: number };
        option_greeks?: { iv: number; delta: number; theta: number; vega: number };
      };
      const list = data as {
        strike_price: number;
        underlying_spot_price: number;
        pcr?: number;
        call_options?: Side;
        put_options?: Side;
      }[];
      const spot = list[0]?.underlying_spot_price ?? 0;
      const at = [...list].sort(
        (a, b) => Math.abs(a.strike_price - spot) - Math.abs(b.strike_price - spot),
      )[0];
      return `${list.length} strikes, spot ${spot}; at ${at?.strike_price}: call ${at?.call_options?.market_data?.ltp} (iv ${at?.call_options?.option_greeks?.iv}, delta ${at?.call_options?.option_greeks?.delta}), put ${at?.put_options?.market_data?.ltp} (iv ${at?.put_options?.option_greeks?.iv}, delta ${at?.put_options?.option_greeks?.delta})`;
    },
  );
const day = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const week = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
await get(
  "1-minute candles (past week)",
  `/v2/historical-candle/${q("NSE_EQ|INE002A01018")}/1minute/${day}/${week}`,
  (data) => {
    const candles = (data as { candles?: unknown[][] }).candles ?? [];
    return `${candles.length} candles, newest ${JSON.stringify(candles[0])}`;
  },
);
await get(
  "1-minute candles (today)",
  `/v2/historical-candle/intraday/${q("NSE_EQ|INE002A01018")}/1minute`,
  (data) => {
    const candles = (data as { candles?: unknown[][] }).candles ?? [];
    return `${candles.length} candles, newest ${JSON.stringify(candles[0])}`;
  },
);
await get("live feed permission", "/v3/feed/market-data-feed/authorize", (data) =>
  (data as { authorized_redirect_uri?: string }).authorized_redirect_uri
    ? "a streaming address was issued (ticks are allowed)"
    : "no address",
);
