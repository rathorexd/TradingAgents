// SPDX-License-Identifier: Apache-2.0
/** NSE's options: the chain of an index or a share, and each contract's prices today and by day. */
import type { Contract } from "../../contracts/option.js";
import { underlyingName } from "../../contracts/option.js";
import type { Call, OptionChain, OptionSide } from "../capabilities.js";
import { DataError } from "../errors.js";
import type { NseClient } from "./http.js";
import { dayOfNse, instantOfNse, nseQueryDay } from "./parse.js";

const LOTS = "https://nsearchives.nseindia.com/content/fo/fo_mktlots.csv";
const HOUR = 3_600_000;
const IST_MS = 5.5 * HOUR;
/** The indices with options on NSE; everything else is a share. */
const INDICES = new Set(["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50", "NIFTYFPI"]);
const none = (text: string) => new DataError("no_data", text, { source: "NSE" });

type Row = Record<string, unknown>;
const number = (value: unknown): number | null => {
  const read = typeof value === "string" ? Number(value.replaceAll(",", "").trim() || Number.NaN) : value;
  return typeof read === "number" && Number.isFinite(read) ? read : null;
};
/** A price; NSE writes 0 where there is none. */
const price = (value: unknown) => number(value) || null;

/** A count of lots; NSE gives fractions where a lot size changed. */
const whole = (value: unknown) => {
  const read = number(value);
  return read === null ? null : Math.round(read);
};

/** 2026-12-29 as NSE names expiries: 29-Dec-2026. */
export function nseDay(date: string): string {
  const month = new Date(`${date}T00:00:00Z`).toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${date.slice(8)}-${month}-${date.slice(0, 4)}`;
}

/** The units in one lot of `underlying` for a contract that expires on `expiry`. */
export async function lotOf(
  client: NseClient,
  underlying: string,
  expiry: string,
  call?: Call,
): Promise<number> {
  const lines = (await client.document(LOTS, call, 12 * HOUR))
    .split(/\r?\n/)
    .map((line) => line.split(",").map((cell) => cell.trim()));
  const month = `${nseDay(expiry).slice(3, 6).toUpperCase()}-${expiry.slice(2, 4)}`;
  const column = lines[0]?.indexOf(month) ?? -1;
  const lot = Number(lines.find((cells) => cells[1] === underlying)?.[column]);
  if (!(lot > 0)) throw none(`NSE lists no lot size of ${underlying} for ${month}`);
  return lot;
}

function sideOf(row: Row | undefined): OptionSide | null {
  if (!row) return null;
  return {
    bid: price(row.buyPrice1),
    bid_quantity: number(row.buyQuantity1),
    ask: price(row.sellPrice1),
    ask_quantity: number(row.sellQuantity1),
    last: price(row.lastPrice),
    change: number(row.change),
    open_interest: whole(row.openInterest),
    open_interest_change: whole(row.changeinOpenInterest),
    volume: number(row.totalTradedVolume),
  };
}

export async function optionChain(
  client: NseClient,
  given: string,
  { expiry }: { expiry?: string | undefined } = {},
  call?: Call,
): Promise<OptionChain> {
  const underlying = underlyingName(given);
  if (!/^[A-Z0-9][A-Z0-9&-]*$/.test(underlying))
    throw new DataError("unsupported", `${given} has no options on NSE`, { source: "NSE" });
  const listed = await client.json<{ expiryDates?: string[] }>(
    `option-chain-contract-info?symbol=${encodeURIComponent(underlying)}`,
    call,
    HOUR,
  );
  const expiries = (listed.expiryDates ?? []).flatMap((one) => dayOfNse(one) ?? []);
  if (!expiries.length) throw none(`${underlying} has no options on NSE`);
  const chosen = expiry ?? (expiries[0] as string);
  if (!expiries.includes(chosen))
    throw none(
      `${underlying} has no options expiring on ${chosen}; it has ${expiries.slice(0, 6).join(", ")}`,
    );
  const answer = await client.json<{
    records?: { timestamp?: string; underlyingValue?: number; data?: Row[] };
  }>(
    `option-chain-v3?type=${INDICES.has(underlying) ? "Indices" : "Equity"}&symbol=${encodeURIComponent(underlying)}&expiry=${nseDay(chosen)}`,
    call,
  );
  const { timestamp, underlyingValue, data = [] } = answer.records ?? {};
  const at = instantOfNse(timestamp ?? null);
  const spot = price(underlyingValue);
  if (!at || !spot || !data.length)
    throw none(`NSE gives no option chain of ${underlying} for ${chosen} now`);
  return {
    underlying,
    spot,
    at,
    expiry: chosen,
    expiries,
    lot: await lotOf(client, underlying, chosen, call),
    rows: data
      .flatMap((row) => {
        const strike = number(row.strikePrice);
        return strike === null
          ? []
          : [{ strike, call: sideOf(row.CE as Row | undefined), put: sideOf(row.PE as Row | undefined) }];
      })
      .sort((a, b) => a.strike - b.strike),
  };
}

/** Today's trades of a contract, a few seconds apart: the instant and the price. */
export async function contractTicks(
  client: NseClient,
  contract: Contract,
): Promise<{ at: number; price: number }[]> {
  const { underlying, expiry, strike, kind } = contract;
  const [year, month, day] = expiry.split("-");
  const name = `${INDICES.has(underlying) ? "OPTIDX" : "OPTSTK"}${underlying}${day}-${month}-${year}${kind}${strike.toFixed(2)}`;
  const answer = await client.json<{ grapthData?: [number, number][] }>(
    `chart-databyindex?index=${encodeURIComponent(name)}`,
  );
  // The times are Indian ones written as if they were UTC.
  return (answer.grapthData ?? [])
    .map(([at, value]) => ({ at: at - IST_MS, price: value }))
    .filter((one) => one.price > 0);
}

export type ContractDay = {
  date: string;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  /** On the last day, the underlying's final settlement price. */
  settle: number | null;
  underlying: number | null;
  lot: number | null;
};

/** A contract's days from `from` to `to`, oldest first; also of one that has expired. */
export async function contractDays(
  client: NseClient,
  contract: Contract,
  from: string,
  to: string,
): Promise<ContractDay[]> {
  const { underlying, expiry, strike, kind } = contract;
  const answer = await client.json<{ data?: Row[] }>(
    `historicalOR/foCPV?from=${nseQueryDay(from)}&to=${nseQueryDay(to)}&instrumentType=${INDICES.has(underlying) ? "OPTIDX" : "OPTSTK"}&symbol=${encodeURIComponent(underlying)}&year=${expiry.slice(0, 4)}&expiryDate=${nseDay(expiry)}&optionType=${kind}&strikePrice=${strike}`,
  );
  return (answer.data ?? [])
    .flatMap((row) => {
      const date = dayOfNse(String(row.FH_TIMESTAMP ?? ""));
      return date
        ? [
            {
              date,
              open: price(row.FH_OPENING_PRICE),
              high: price(row.FH_TRADE_HIGH_PRICE),
              low: price(row.FH_TRADE_LOW_PRICE),
              close: price(row.FH_CLOSING_PRICE),
              settle: price(row.FH_SETTLE_PRICE),
              underlying: price(row.FH_UNDERLYING_VALUE),
              lot: price(row.FH_MARKET_LOT),
            },
          ]
        : [];
    })
    .sort((a, b) => a.date.localeCompare(b.date));
}
