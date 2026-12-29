// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Option strategies whose loss has a limit, as legs set by how far from the money they are, and what one made over
 * past expiries when opened a set number of days before and held to the end.
 */
import {
  boundsOf,
  breakevensOf,
  chanceOfGain,
  forwardOf,
  impliedVolatility,
  intrinsic,
  type Leg,
  yearsBetween,
} from "../compute/options.js";
import type { Contract } from "../contracts/option.js";
import type { OptionChain, OptionSide } from "../data/capabilities.js";
import { exerciseTax, optionCharges } from "../paper/charges.js";

export type LegPlan = {
  side: "buy" | "sell";
  kind: "CE" | "PE" /** Percent from the money: 1.5 is 1.5% above. */;
  away: number;
};
export type Strategy = { id: string; name: string; view: string; legs: readonly LegPlan[] };

const leg = (side: LegPlan["side"], kind: LegPlan["kind"], away: number): LegPlan => ({ side, kind, away });
export const STRATEGIES: readonly Strategy[] = [
  {
    id: "long-call",
    name: "Long call",
    view: "a rise soon; loses the premium otherwise",
    legs: [leg("buy", "CE", 0)],
  },
  {
    id: "long-put",
    name: "Long put",
    view: "a fall soon; loses the premium otherwise",
    legs: [leg("buy", "PE", 0)],
  },
  {
    id: "bull-call-spread",
    name: "Bull call spread",
    view: "a moderate rise; cheaper than a call, with the gain capped",
    legs: [leg("buy", "CE", 0), leg("sell", "CE", 1.5)],
  },
  {
    id: "bear-put-spread",
    name: "Bear put spread",
    view: "a moderate fall; cheaper than a put, with the gain capped",
    legs: [leg("buy", "PE", 0), leg("sell", "PE", -1.5)],
  },
  {
    id: "bull-put-spread",
    name: "Bull put spread",
    view: "no fall of more than 1%: keeps the premium received, loses more than that when wrong",
    legs: [leg("buy", "PE", -2.5), leg("sell", "PE", -1)],
  },
  {
    id: "bear-call-spread",
    name: "Bear call spread",
    view: "no rise of more than 1%: keeps the premium received, loses more than that when wrong",
    legs: [leg("buy", "CE", 2.5), leg("sell", "CE", 1)],
  },
  {
    id: "iron-condor",
    name: "Iron condor",
    view: "a quiet market within 1.5% either way: keeps the premium, loses more than that on a large move",
    legs: [leg("buy", "PE", -3), leg("sell", "PE", -1.5), leg("buy", "CE", 3), leg("sell", "CE", 1.5)],
  },
  {
    id: "long-straddle",
    name: "Long straddle",
    view: "a large move either way; loses to time when the market stays put",
    legs: [leg("buy", "CE", 0), leg("buy", "PE", 0)],
  },
  {
    id: "long-strangle",
    name: "Long strangle",
    view: "a move of well over 2% either way; cheaper than a straddle, and loses it all when the market stays put",
    legs: [leg("buy", "CE", 2), leg("buy", "PE", -2)],
  },
  {
    id: "iron-butterfly",
    name: "Iron butterfly",
    view: "a market that ends near where it is: receives the most premium, and loses on a move of more than about 1%",
    legs: [leg("buy", "PE", -2.5), leg("sell", "PE", 0), leg("buy", "CE", 2.5), leg("sell", "CE", 0)],
  },
  {
    id: "wide-condor",
    name: "Wide iron condor",
    view: "a market within 2.5% either way: wins more often than the iron condor, for less premium",
    legs: [leg("buy", "PE", -4), leg("sell", "PE", -2.5), leg("buy", "CE", 4), leg("sell", "CE", 2.5)],
  },
];

/** The listed strike nearest to `price`. */
export const nearest = (strikes: readonly number[], price: number) =>
  strikes.reduce(
    (best, one) => (Math.abs(one - price) < Math.abs(best - price) ? one : best),
    strikes[0] ?? price,
  );

export const middleOf = (side: OptionSide | null | undefined): number | null =>
  side ? (side.bid && side.ask ? (side.bid + side.ask) / 2 : side.last) : null;

export type Plan = {
  strategy: Strategy;
  underlying: string;
  expiry: string;
  spot: number;
  at: string;
  lot: number;
  lots: number;
  /** The legs bought first: an option is sold only once another covers it. */
  legs: { side: "buy" | "sell"; contract: Contract; price: number }[];
  /** Rupees paid (positive) or received (negative), before charges. */
  cost: number;
  charges: number;
  mostGain: number | null;
  mostLoss: number;
  breakevens: number[];
  chance: number | null;
  daysLeft: number;
  /** Why it cannot be traded as planned, if so. */
  problem?: string;
};

/** `strategy` on `chain` at the bids and asks of the moment. */
export function planOf(strategy: Strategy, chain: OptionChain, lots = 1): Plan {
  const years = yearsBetween(Date.parse(chain.at), Date.parse(`${chain.expiry}T10:00:00Z`));
  const both = chain.rows.filter((row) => middleOf(row.call) && middleOf(row.put));
  const close = both.find(
    (row) =>
      row.strike ===
      nearest(
        both.map((one) => one.strike),
        chain.spot,
      ),
  );
  const forward = close
    ? forwardOf(close.strike, middleOf(close.call) as number, middleOf(close.put) as number, years)
    : chain.spot;
  const strikes = chain.rows.map((row) => row.strike);
  let problem: string | undefined;
  const legs = [...strategy.legs]
    .sort((a, b) => Number(a.side === "sell") - Number(b.side === "sell"))
    .map(({ side, kind, away }) => {
      const strike = nearest(strikes, forward * (1 + away / 100));
      const row = chain.rows.find((one) => one.strike === strike);
      const quoted = kind === "CE" ? row?.call : row?.put;
      const price = (side === "buy" ? quoted?.ask : quoted?.bid) ?? null;
      if (!price) problem ??= `no one ${side === "buy" ? "offers" : "bids for"} the ${strike} ${kind} now`;
      return {
        side,
        contract: { underlying: chain.underlying, expiry: chain.expiry, strike, kind },
        price: price ?? middleOf(quoted) ?? 0,
      };
    });
  if (new Set(legs.map((one) => `${one.contract.strike}${one.contract.kind}`)).size < legs.length)
    problem ??= "its strikes fall together: the listed strikes are too far apart for this strategy";
  const units = chain.lot * lots;
  const held: Leg[] = legs.map(({ side, contract }) => ({
    kind: contract.kind,
    strike: contract.strike,
    quantity: side === "buy" ? units : -units,
  }));
  const cost = legs.reduce((sum, one) => sum + one.price * units * (one.side === "buy" ? 1 : -1), 0);
  const { least, most } = boundsOf(held);
  const atm = close
    ? impliedVolatility("CE", middleOf(close.call) as number, forward, close.strike, years)
    : null;
  return {
    strategy,
    underlying: chain.underlying,
    expiry: chain.expiry,
    spot: chain.spot,
    at: chain.at,
    lot: chain.lot,
    lots,
    legs,
    cost,
    charges: legs.reduce(
      (sum, one) => sum + optionCharges(one.side === "buy" ? "BUY" : "SELL", one.price * units),
      0,
    ),
    mostGain: Number.isFinite(most) ? most - cost : null,
    mostLoss: cost - least,
    breakevens: breakevensOf(held, cost),
    chance: atm ? chanceOfGain(held, cost, forward, years, atm) : null,
    daysLeft: years * 365,
    ...(problem ? { problem } : {}),
  };
}

// Testing on past expiries -----------------------------------------------------------------------

/** One day of one contract, as the exchange recorded it. */
export type PastDay = {
  date: string;
  close: number | null;
  settle: number | null;
  underlying: number | null;
  lot?: number;
};
export type PastTrade = {
  expiry: string;
  entered: string;
  spot: number;
  strikes: string;
  /** Rupees for one lot, after charges. */
  cost: number;
  gain: number;
  mostLoss: number;
  settled: number;
};
export type PastResult = {
  strategy: string;
  underlying: string;
  days: number;
  trades: PastTrade[];
  /** Expiries left out, and why. */
  skipped: { expiry: string; why: string }[];
};

/** What crossing the spread costs on each leg: a hundredth of the premium, a tick at least. */
export const SLIPPAGE = 0.01;
export const TICK = 0.05;

/** The step between the strikes that trade well, by the underlying's price. */
export const stepFor = (underlying: string, price: number) =>
  underlying === "NIFTY"
    ? 100
    : underlying === "BANKNIFTY"
      ? 500
      : price > 5000
        ? 100
        : price > 1000
          ? 20
          : price > 250
            ? 10
            : 5;

/**
 * `strategy` opened `days` calendar days before each of `expiries` at that day's close and held to expiry.
 * `closes` are the underlying's daily closes; `history` reads one contract's days from a date to its expiry.
 */
export async function testStrategy(
  strategy: Strategy,
  underlying: string,
  expiries: readonly string[],
  days: number,
  closes: ReadonlyMap<string, number>,
  history: (contract: Contract, from: string) => Promise<PastDay[]>,
  lotOf: (expiry: string) => number | undefined = () => undefined,
): Promise<PastResult> {
  const sessions = [...closes.keys()].sort();
  const trades: PastTrade[] = [];
  const skipped: PastResult["skipped"] = [];
  let free = "";
  for (const expiry of [...expiries].sort()) {
    const from = new Date(Date.parse(`${expiry}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    const entered = sessions.find((date) => date >= from);
    // One position at a time: an expiry that comes before the last one ended is passed over.
    if (!entered || entered >= expiry || entered < free) continue;
    const spot = closes.get(entered) as number;
    const step = stepFor(underlying, spot);
    const legs = strategy.legs.map((one) => ({
      ...one,
      contract: {
        underlying,
        expiry,
        kind: one.kind,
        strike: Math.round((spot * (1 + one.away / 100)) / step) * step,
      },
    }));
    const read = await Promise.all(legs.map((one) => history(one.contract, entered)));
    const first = read.map((rows) => rows.find((row) => row.date === entered));
    const last = read[0]?.find((row) => row.date === expiry);
    const final =
      last?.settle && last.underlying && Math.abs(last.settle / last.underlying - 1) < 0.1
        ? last.settle
        : last?.underlying;
    const lot = first[0]?.lot ?? lotOf(expiry);
    if (first.some((row) => !row?.close) || !final || !lot) {
      skipped.push({
        expiry,
        why: !final ? "no settlement price" : "a leg has no price on the day of entry",
      });
      continue;
    }
    free = expiry;
    let cost = 0;
    let charges = 0;
    let worth = 0;
    const held: Leg[] = legs.map((one, i) => {
      const close = first[i]?.close as number;
      const lost = Math.max(TICK, close * SLIPPAGE);
      const price = one.side === "buy" ? close + lost : Math.max(TICK, close - lost);
      const quantity = one.side === "buy" ? lot : -lot;
      cost += price * quantity;
      charges += optionCharges(one.side === "buy" ? "BUY" : "SELL", price * lot);
      const value = intrinsic(one.kind, one.contract.strike, final) * quantity;
      worth += value;
      if (value > 0) charges += exerciseTax(value);
      return { kind: one.kind, strike: one.contract.strike, quantity };
    });
    trades.push({
      expiry,
      entered,
      spot,
      strikes: legs
        .map((one) => `${one.side === "buy" ? "+" : "-"}${one.contract.strike}${one.kind}`)
        .join(" "),
      cost,
      gain: worth - cost - charges,
      mostLoss: cost - boundsOf(held).least,
      settled: final,
    });
  }
  return { strategy: strategy.id, underlying, days, trades, skipped };
}
