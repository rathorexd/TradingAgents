// SPDX-License-Identifier: Apache-2.0
/** NSE's options: a chain with its volatility and Greeks, and what a position of several options can make or lose. */
import { z } from "zod";
import {
  boundsOf,
  breakevensOf,
  chanceOfGain,
  forwardOf,
  greeksOf,
  impliedVolatility,
  intrinsic,
  type Leg,
  type OptionKind,
  yearsBetween,
} from "../compute/options.js";
import { round } from "../compute/series.js";
import { expiryDay } from "../contracts/option.js";
import type { OptionChain, OptionSide, Options } from "../data/capabilities.js";
import { DataError } from "../data/errors.js";
import { referenceTo } from "./references.js";
import { defineTool } from "./tool.js";
import { amount, provenanceOf, roomIn, shownOf } from "./tool-text.js";

const underlying = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .describe("NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, or an NSE ticker with options such as RELIANCE");
const expiry = z
  .string()
  .trim()
  .transform((value, context) => {
    const day = expiryDay(value);
    if (!day) context.addIssue({ code: "custom", message: "a date such as 2026-12-29 or 29DEC26" });
    return day ?? "";
  })
  .optional()
  .describe("The expiry date; the nearest unless given");

const maybe = z.number().nullable();
const SIDE = z.object({
  bid: maybe,
  ask: maybe,
  last: maybe,
  /** Percent a year, worked out from the middle of bid and ask. */
  iv: maybe,
  delta: maybe,
  /** Per unit over one day. */
  theta: maybe,
  oi: maybe,
  oi_change: maybe,
  volume: maybe,
});
const CHAIN = z.object({
  underlying: z.string(),
  spot: z.number(),
  forward: z.number(),
  at: z.string(),
  expiry: z.string(),
  days_left: z.number(),
  other_expiries: z.array(z.string()),
  lot: z.number(),
  atm_strike: z.number(),
  atm_iv: maybe,
  /** What the at-the-money call and put cost together: about the move prices allow for by expiry. */
  straddle: maybe,
  straddle_percent: maybe,
  put_call_oi: maybe,
  most_call_oi: z.array(z.object({ strike: z.number(), oi: z.number() })),
  most_put_oi: z.array(z.object({ strike: z.number(), oi: z.number() })),
  max_pain: maybe,
  strikes: z.array(z.object({ strike: z.number(), call: SIDE.nullable(), put: SIDE.nullable() })),
});

/** The middle of bid and ask when both are there, else the last price. */
export const middleOf = (side: OptionSide | null): number | null =>
  side ? (side.bid && side.ask ? (side.bid + side.ask) / 2 : side.last) : null;

/** What a chain's prices say together: the forward, the time left and the volatility at the money. */
function read(chain: OptionChain) {
  const years = yearsBetween(Date.parse(chain.at), Date.parse(`${chain.expiry}T10:00:00Z`));
  const priced = chain.rows.flatMap((row) => {
    const [call, put] = [middleOf(row.call), middleOf(row.put)];
    return call && put ? [{ strike: row.strike, call, put }] : [];
  });
  const nearest = (to: number) =>
    priced.reduce<(typeof priced)[number] | undefined>(
      (best, one) => (!best || Math.abs(one.strike - to) < Math.abs(best.strike - to) ? one : best),
      undefined,
    );
  const close = nearest(chain.spot);
  const forward = close ? forwardOf(close.strike, close.call, close.put, years) : chain.spot;
  const atm = nearest(forward);
  const iv = (kind: OptionKind, strike: number, price: number | null) =>
    price ? impliedVolatility(kind, price, forward, strike, years) : null;
  // The side out of the money tells volatility best: the other is mostly intrinsic value.
  const atmIv = atm
    ? iv(atm.strike >= forward ? "CE" : "PE", atm.strike, atm.strike >= forward ? atm.call : atm.put)
    : null;
  return { years, forward, atm, atmIv, iv };
}

/** The strike where option holders together would be paid least at expiry. */
function maxPainOf(chain: OptionChain): number | null {
  const paid = (at: number) =>
    chain.rows.reduce(
      (sum, row) =>
        sum +
        (row.call?.open_interest ?? 0) * intrinsic("CE", row.strike, at) +
        (row.put?.open_interest ?? 0) * intrinsic("PE", row.strike, at),
      0,
    );
  return (
    chain.rows.reduce<{ strike: number; paid: number } | null>((best, { strike }) => {
      const total = paid(strike);
      return !best || total < best.paid ? { strike, paid: total } : best;
    }, null)?.strike ?? null
  );
}

export function optionChainTool(options: Options) {
  return defineTool({
    name: "option_chain",
    description:
      "NSE's option chain of an index or a share for one expiry: bid, ask, implied volatility, delta, daily time decay, open " +
      "interest and volume (in lots) at the strikes around the money, with the lot size, the forward, the volatility at the " +
      "money, the move the straddle allows for, the put-call ratio, the strikes with most open interest and max pain. Open " +
      "interest shows where positions are, not who is right.",
    kind: "data",
    parallelSafe: true,
    input: z.object({
      symbol: underlying,
      expiry,
      strikes: z
        .number()
        .int()
        .min(1)
        .max(40)
        .default(8)
        .describe("Strikes to show on each side of the money"),
    }),
    output: CHAIN,
    async run({ symbol, expiry, strikes }, { signal }) {
      const sourced = await options.chain(symbol, { expiry }, { signal });
      const chain = sourced.data;
      const { years, forward, atm, atmIv, iv } = read(chain);
      const sideOf = (kind: OptionKind, strike: number, side: OptionSide | null) => {
        if (!side) return null;
        const own = iv(kind, strike, middleOf(side));
        // Deep in the money a price says little of volatility: the Greeks then use the one at the money.
        const used = own ?? atmIv;
        const greeks = used && years ? greeksOf(kind, forward, strike, years, used) : null;
        return {
          bid: side.bid,
          ask: side.ask,
          last: side.last,
          iv: own === null ? null : round(own * 100, 1),
          delta: greeks ? round(greeks.delta, 2) : null,
          theta: greeks ? round(greeks.theta, 2) : null,
          oi: side.open_interest,
          oi_change: side.open_interest_change,
          volume: side.volume,
        };
      };
      const at = atm?.strike ?? chain.spot;
      const middle = chain.rows.findIndex((row) => row.strike >= at);
      const from = Math.max(0, middle - strikes);
      const total = (side: "call" | "put") =>
        chain.rows.reduce((sum, row) => sum + (row[side]?.open_interest ?? 0), 0);
      const most = (side: "call" | "put") =>
        chain.rows
          .map((row) => ({ strike: row.strike, oi: row[side]?.open_interest ?? 0 }))
          .sort((a, b) => b.oi - a.oi)
          .slice(0, 3);
      const straddle = atm ? atm.call + atm.put : null;
      return {
        payload: {
          underlying: chain.underlying,
          spot: chain.spot,
          forward: round(forward),
          at: chain.at,
          expiry: chain.expiry,
          days_left: round(years * 365, 1),
          other_expiries: chain.expiries.filter((one) => one !== chain.expiry).slice(0, 6),
          lot: chain.lot,
          atm_strike: at,
          atm_iv: atmIv === null ? null : round(atmIv * 100, 1),
          straddle: straddle === null ? null : round(straddle),
          straddle_percent: straddle === null ? null : round((straddle / chain.spot) * 100),
          put_call_oi: total("call") ? round(total("put") / total("call")) : null,
          most_call_oi: most("call"),
          most_put_oi: most("put"),
          max_pain: maxPainOf(chain),
          strikes: chain.rows.slice(from, middle + strikes + 1).map((row) => ({
            strike: row.strike,
            call: sideOf("CE", row.strike, row.call),
            put: sideOf("PE", row.strike, row.put),
          })),
        },
        provenance: provenanceOf(sourced, { subject: chain.underlying, as_of: chain.at }),
        summary: `${chain.underlying} options, ${chain.expiry}`,
      };
    },
    render(chain, { id, room }) {
      const most = (rows: { strike: number; oi: number }[]) =>
        rows.map((one) => `${one.strike} (${amount(one.oi)})`).join(", ");
      const head = [
        `${chain.underlying} options expiring ${chain.expiry} (${chain.days_left} days), as of ${chain.at}: spot ${chain.spot}, forward ${chain.forward}, 1 lot = ${chain.lot}`,
        `at the money ${chain.atm_strike}: implied volatility ${chain.atm_iv ?? "?"}% a year, straddle ${chain.straddle ?? "?"} (${chain.straddle_percent ?? "?"}% of spot)`,
        `put-call open interest ${chain.put_call_oi ?? "?"}; most call OI at ${most(chain.most_call_oi)}; most put OI at ${most(chain.most_put_oi)}; max pain ${chain.max_pain ?? "?"}`,
        `other expiries: ${chain.other_expiries.join(", ")}`,
        "each side: bid/ask, IV%, delta, theta a day, OI (change) in lots",
      ];
      const side = (one: z.infer<typeof SIDE> | null) =>
        one
          ? `${one.bid ?? "-"}/${one.ask ?? "-"} ${one.iv ?? "-"}% d${one.delta ?? "-"} t${one.theta ?? "-"} ${one.oi === null ? "-" : amount(one.oi)} (${one.oi_change === null ? "-" : amount(one.oi_change)})`
          : "none";
      const rows = chain.strikes.map(
        (row) =>
          `${row.strike}${row.strike === chain.atm_strike ? " ATM" : ""} | CE ${side(row.call)} | PE ${side(row.put)}`,
      );
      return [...head, ...shownOf(rows, roomIn(room, head), id ? referenceTo(id, "strikes") : undefined)];
    },
  });
}

const LEG = z.object({
  side: z.enum(["buy", "sell"]),
  type: z.enum(["CE", "PE"]).describe("CE is a call, PE a put"),
  strike: z.number().positive(),
  lots: z.number().int().min(1).max(500).default(1),
});
const PAYOFF = z.object({
  underlying: z.string(),
  spot: z.number(),
  at: z.string(),
  expiry: z.string(),
  lot: z.number(),
  legs: z.array(
    z.object({ side: z.string(), type: z.string(), strike: z.number(), lots: z.number(), price: z.number() }),
  ),
  /** Rupees paid (positive) or received (negative), at the asks for what is bought and the bids for what is sold. */
  cost: z.number(),
  /** Null when nothing bounds it. */
  most_gain: maybe,
  most_loss: maybe,
  breakevens: z.array(z.number()),
  chance_of_gain: maybe,
  delta: maybe,
  theta: maybe,
  vega: maybe,
  at_expiry: z.array(z.object({ underlying: z.number(), gain: z.number() })),
});

export function optionPayoffTool(options: Options) {
  return defineTool({
    name: "option_payoff",
    description:
      "What an option position (one to six legs of one expiry) costs at NSE's bids and asks now, and what it can make or lose " +
      "at expiry: the largest gain and loss, breakevens, the chance of any gain that its implied volatility gives, its Greeks, " +
      "and the result over a range of prices, in rupees for the whole position before charges. Use it before proposing any " +
      "option trade.",
    kind: "data",
    parallelSafe: true,
    input: z.object({ symbol: underlying, expiry, legs: z.array(LEG).min(1).max(6) }),
    output: PAYOFF,
    async run({ symbol, expiry, legs }, { signal }) {
      const sourced = await options.chain(symbol, { expiry }, { signal });
      const chain = sourced.data;
      const { years, forward, atmIv, iv } = read(chain);
      const priced = legs.map((leg) => {
        const row = chain.rows.find((one) => one.strike === leg.strike);
        const side = leg.type === "CE" ? row?.call : row?.put;
        const price = leg.side === "buy" ? side?.ask : side?.bid;
        if (!side || !price)
          throw new DataError(
            "no_data",
            `no one ${leg.side === "buy" ? "offers" : "bids for"} ${chain.underlying} ${chain.expiry} ${leg.strike} ${leg.type} now`,
            { source: sourced.source },
          );
        const quantity = leg.lots * chain.lot * (leg.side === "buy" ? 1 : -1);
        const volatility = iv(leg.type, leg.strike, middleOf(side)) ?? atmIv;
        return {
          ...leg,
          price,
          quantity,
          greeks: volatility && years ? greeksOf(leg.type, forward, leg.strike, years, volatility) : null,
        };
      });
      const held: Leg[] = priced.map((leg) => ({
        kind: leg.type,
        strike: leg.strike,
        quantity: leg.quantity,
      }));
      const cost = priced.reduce((sum, leg) => sum + leg.price * leg.quantity, 0);
      const { least, most } = boundsOf(held);
      const greek = (name: "delta" | "theta" | "vega") =>
        priced.every((leg) => leg.greeks)
          ? round(priced.reduce((sum, leg) => sum + (leg.greeks?.[name] ?? 0) * leg.quantity, 0))
          : null;
      // The strikes, and one and two of the moves the volatility makes usual by then.
      const usual = atmIv ? forward * atmIv * Math.sqrt(years) : forward * 0.05;
      const points = [
        ...new Set([
          ...held.map((leg) => leg.strike),
          ...[-2, -1, 0, 1, 2].map((n) => Math.round(forward + n * usual)),
        ]),
      ].sort((a, b) => a - b);
      return {
        payload: {
          underlying: chain.underlying,
          spot: chain.spot,
          at: chain.at,
          expiry: chain.expiry,
          lot: chain.lot,
          legs: priced.map(({ side, type, strike, lots, price }) => ({ side, type, strike, lots, price })),
          cost: round(cost),
          most_gain: Number.isFinite(most) ? round(most - cost) : null,
          most_loss: Number.isFinite(least) ? round(cost - least) : null,
          breakevens: breakevensOf(held, cost).map((one) => round(one)),
          chance_of_gain: atmIv ? round(chanceOfGain(held, cost, forward, years, atmIv) * 100, 0) : null,
          delta: greek("delta"),
          theta: greek("theta"),
          vega: greek("vega"),
          at_expiry: points.map((at) => ({
            underlying: at,
            gain: round(
              held.reduce((sum, leg) => sum + leg.quantity * intrinsic(leg.kind, leg.strike, at), 0) - cost,
              0,
            ),
          })),
        },
        provenance: provenanceOf(sourced, { subject: chain.underlying, as_of: chain.at }),
        summary: `${chain.underlying} option position, ${chain.expiry}`,
      };
    },
    render(answer) {
      const rupees = (value: number | null, open: string) => (value === null ? open : `₹${amount(value)}`);
      return [
        `${answer.underlying} ${answer.expiry}, spot ${answer.spot}, as of ${answer.at}, 1 lot = ${answer.lot}:`,
        ...answer.legs.map(
          (leg) => `  ${leg.side} ${leg.lots} lot ${leg.strike} ${leg.type} at ${leg.price}`,
        ),
        answer.cost >= 0 ? `pays ${rupees(answer.cost, "")}` : `receives ${rupees(-answer.cost, "")}`,
        `most it can make: ${rupees(answer.most_gain, "no limit")}; most it can lose: ${rupees(answer.most_loss, "NO LIMIT")}`,
        `breakeven at ${answer.breakevens.join(" and ") || "no price"}; chance of any gain about ${answer.chance_of_gain ?? "?"}% (from the volatility at the money, without drift; before charges)`,
        `now: ${answer.delta ?? "?"} rupees for each point the underlying moves, ${answer.theta ?? "?"} a day from time, ${answer.vega ?? "?"} for each point of volatility`,
        `at expiry: ${answer.at_expiry.map((one) => `${one.underlying}: ${one.gain}`).join("; ")}`,
      ];
    },
  });
}
