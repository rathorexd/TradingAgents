// SPDX-License-Identifier: Apache-2.0
/** The Indian sources' readers and keys, offline: `npm test` (bun test). */
import { expect, test } from "bun:test";
import { homeKey } from "../src/contracts/market.js";
import { DataError } from "../src/data/errors.js";
import { type KiteRunner, kiteProvider } from "../src/data/india/kite.js";
import { adjusted, NseMcp } from "../src/data/india/nsemcp.js";
import { ratesOf } from "../src/data/india/official.js";
import {
  actionsOf,
  csvRows,
  dayOfNse,
  instantOfNse,
  numberOf,
  statementOf,
} from "../src/data/india/parse.js";
import { isInstrumentKey } from "../src/data/instrument-key.js";

test("bare tickers and Indian spellings become NSE and BSE keys", () => {
  const read = (key: string) => homeKey(key, { indices: true }, "in");
  expect(read("infy")).toBe("XNSE:INFY");
  expect(read("M&M")).toBe("XNSE:M&M");
  expect(read("BSE:TCS")).toBe("XBOM:TCS");
  expect(read("TCS.BO")).toBe("XBOM:TCS");
  expect(read("XNAS:AAPL")).toBe("XNAS:AAPL");
  expect(read("NIFTY")).toBe("series:in.equity_index.nifty_50");
  expect(homeKey("AAPL", {}, "us")).toBe("AAPL");
  expect(isInstrumentKey("XNSE:M&M")).toBe(true);
});

test("corporate actions", () => {
  expect(actionsOf("Dividend - Rs 5.50 Per Share")).toEqual([
    { type: "dividend", value: 5.5, unit: "INR per share" },
  ]);
  expect(actionsOf("Bonus 1:1")).toEqual([{ type: "split", value: 2, unit: "ratio" }]);
  expect(
    actionsOf("Face Value Split (Sub-Division) - From Rs 10/- Per Share To Rs 2/- Per Share")[0],
  ).toMatchObject({ type: "split", value: 5 });
  expect(actionsOf("Annual General Meeting")).toEqual([]);
});

test("NSE's days, instants and numbers", () => {
  expect(dayOfNse("23-Dec-2026")).toBe("2026-12-23");
  expect(instantOfNse("23-Dec-2026 15:30:00")).toBe("2026-12-23T10:00:00.000Z");
  expect(numberOf("1,234.5")).toBe(1234.5);
  expect(numberOf("-")).toBeNull();
  expect(csvRows('A,B\n"x, y",2')[0]).toEqual({ A: "x, y", B: "2" });
});

test("a results filing gives its quarter and leaves segments and mis-scaled ratios out", () => {
  const context = (id: string, start: string, end: string) =>
    `<xbrli:context id="${id}"><xbrli:period><xbrli:startDate>${start}</xbrli:startDate><xbrli:endDate>${end}</xbrli:endDate></xbrli:period></xbrli:context>`;
  const fact = (tag: string, id: string, unit: string, value: string) =>
    `<in-capmkt:${tag} contextRef="${id}" decimals="INF" unitRef="${unit}">${value}</in-capmkt:${tag}>`;
  const read = statementOf(
    [
      context("OneD", "2026-07-01", "2026-09-30"),
      context("FourD", "2026-04-01", "2026-09-30"),
      fact("RevenueFromOperations", "OneD", "INR", "100"),
      fact("RevenueFromOperations", "FourD", "INR", "190"),
      fact("DebtEquityRatio", "OneD", "pure", "0.0041"),
      fact("SegmentRevenue", "OneD", "INR", "7"),
    ].join(""),
    "income_statement",
    "quarterly",
  );
  expect(read?.start).toBe("2026-07-01");
  expect(read?.lines).toEqual([{ line: "Revenue From Operations", value: 100, unit: "INR" }]);
});

test("RBI's rates", () => {
  const rates = ratesOf(
    "<td>Policy Repo Rate</td><td>: 6.00%</td><td>91 day T-bills</td><td>: 6.1342%*</td><td>6.94% GS 2036</td><td>: 7.1%</td>",
  );
  expect(rates.policy[0]).toEqual({ name: "Policy Repo Rate", percent: 6 });
  expect(rates.bonds.map((one) => one.percent)).toEqual([6.1342, 7.1]);
});

// The shapes below are those of kite-cli's own recorded outputs (tests/fixtures/cli-output).
const kite = (run: KiteRunner) => kiteProvider({ run, now: () => new Date("2026-12-23T12:00:00Z") });

test("Kite: quotes against the previous close, candles by exact symbol, and reads only", async () => {
  const commands: string[][] = [];
  const provider = kite(async (command) => {
    commands.push([...command]);
    if (command[1] === "quote")
      return {
        "NSE:INFY": {
          last_price: 1412.95,
          net_change: 0,
          volume: 7360198,
          timestamp: "2021-06-08 15:45:56",
          ohlc: { open: 1396, high: 1421.75, low: 1395.55, close: 1389.65 },
        },
      };
    if (command[1] === "resolve")
      return {
        matches: [
          { exchange: "NSE", tradingsymbol: "M&MFIN", instrument_token: 1 },
          { exchange: "NSE", tradingsymbol: "M&M", instrument_token: 2 },
        ],
      };
    return { candles: [["2026-12-22T00:00:00+0530", 1, 3, 1, 2, 10]] };
  });
  const quote = await provider.capabilities.quotes?.quote("XNSE:INFY");
  expect(quote).toMatchObject({ price: 1412.95, change: 23.3, price_time: "2021-06-08T10:15:56.000Z" });
  const bars = await provider.capabilities.priceHistory?.daily("XNSE:M&M", {
    from: "2026-12-20",
    to: "2026-12-23",
  });
  expect(bars?.bars[0]).toMatchObject({ date: "2026-12-22", close: 2 });
  expect(commands.at(-1)).toContain("2");
  for (const [group, action] of commands)
    expect(["market quote", "market resolve", "historical candles"]).toContain(`${group} ${action}`);
});

test("Kite signed out: the next source is asked, and the program is not started again at once", async () => {
  let runs = 0;
  const provider = kite(async () => {
    runs++;
    throw new DataError("not_configured", "Kite is not signed in", { source: "Kite" });
  });
  for (let i = 0; i < 2; i++)
    await expect(provider.capabilities.quotes?.quote("XNSE:INFY")).rejects.toMatchObject({
      kind: "not_configured",
    });
  expect(runs).toBe(1);
});

test("official prices are put on today's shares by NSE's own factors", () => {
  const bar = (date: string, close: number, volume: number) => ({
    date,
    open: close,
    high: close,
    low: close,
    close,
    volume,
  });
  // A 10-to-2 split and a 3:1 bonus on the same day: one old share is twenty new ones.
  const bars = [bar("2026-12-22", 54735, 100), bar("2026-12-23", 3270, 6000)];
  const now = adjusted(bars, [
    { ex: "2026-12-23", factor: 0.2 },
    { ex: "2026-12-23", factor: 0.25 },
  ]);
  expect(now[0]).toEqual(bar("2026-12-22", 2736.75, 2000));
  expect(now[1]).toEqual(bar("2026-12-23", 3270, 6000));
  expect(adjusted(bars, [{ ex: "2026-12-23", factor: 1 }])).toEqual(bars);
});

test("NSE's servers are read page by page, and a live quote carries India's time as an instant", async () => {
  const answer = (value: unknown) =>
    new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ text: JSON.stringify(value) }] } }),
    );
  const row = (date: string, close: number, series = "EQ") => ({
    date,
    series,
    open: close,
    high: close,
    low: close,
    close,
    volume: 10,
  });
  const asked: string[] = [];
  const mcp = new NseMcp(
    (async (_url: unknown, init?: RequestInit) => {
      const { params } = JSON.parse(String(init?.body)) as {
        params: { name: string; arguments: Record<string, unknown> };
      };
      asked.push(`${params.name} ${params.arguments.endDate ?? ""}`.trim());
      if (params.name === "get_corporate_actions")
        return answer({
          actions: [
            { exDate: "2026-10-01", adjustmentFactor: 0.5 },
            { exDate: "2026-08-01", adjustmentFactor: 1 },
          ],
        });
      if (params.name === "cm_get_stock_quote")
        return answer({
          stock: {
            series: "EQ",
            lastTradedPrice: 101.5,
            openPrice: 100,
            highPrice: 102,
            lowPrice: 99,
            volume: 5,
            latestTimestamp: "2026-12-24 15:29:58",
          },
        });
      return params.arguments.endDate === "today"
        ? answer({
            data: [row("2026-10-01", 50), row("2026-10-02", 51), row("2026-10-02", 49, "BE")],
            from_date: "2026-10-01",
            next_end_date: "2026-09-30",
          })
        : answer({ data: [row("2026-09-30", 100)], from_date: "2026-07-01", next_end_date: "2026-06-30" });
    }) as typeof fetch,
    undefined,
    0,
  );
  expect(await mcp.daily("ABC", "2026-09-01", "2026-10-02")).toEqual([
    { date: "2026-09-30", open: 50, high: 50, low: 50, close: 50, volume: 20 },
    { date: "2026-10-01", open: 50, high: 50, low: 50, close: 50, volume: 10 },
    { date: "2026-10-02", open: 51, high: 51, low: 51, close: 51, volume: 10 },
  ]);
  expect(asked).toEqual(["get_stock_history today", "get_stock_history 2026-09-30", "get_corporate_actions"]);
  const quote = await mcp.quote("ABC");
  expect(quote.price).toBe(101.5);
  expect(quote.at).toBe("2026-12-24T09:59:58.000Z");
  const failing = new NseMcp(
    (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
    undefined,
    0,
  );
  expect(failing.quote("ABC")).rejects.toBeInstanceOf(DataError);
});
