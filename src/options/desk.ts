// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** Option strategies planned on NSE's chain, tested on its past prices, and traded in the paper account. */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { boundsOf, type Leg } from "../compute/options.js";
import { type Contract, contractKey, contractOf, underlyingName } from "../contracts/option.js";
import type { OptionChain } from "../data/capabilities.js";
import { DataError } from "../data/errors.js";
import { NseClient } from "../data/india/http.js";
import { contractDays, optionChain } from "../data/india/options.js";
import { dayOfNse } from "../data/india/parse.js";
import { yahooIndiaProvider } from "../data/india/yahoo.js";
import { type PaperBroker, PaperRefusal, type View } from "../paper/broker.js";
import { indianDay } from "../paper/session.js";
import { choose, EXITS, type Regime, type Replay, regimeOf, replay } from "./auto.js";
import {
  middleOf,
  nearest,
  type PastDay,
  type PastResult,
  type Plan,
  planOf,
  STRATEGIES,
  type Strategy,
  testStrategy,
} from "./strategies.js";
import { type VrpStudy, vrpStudy } from "./vrp.js";

const DAY_MS = 86_400_000;
const INDICES: Record<string, string> = {
  NIFTY: "series:in.equity_index.nifty_50",
  BANKNIFTY: "series:in.equity_index.nifty_bank",
};

/** What the scan looks at unless told: the two indices and the shares whose options trade most. */
export const SCANNED = [
  "NIFTY",
  "BANKNIFTY",
  "RELIANCE",
  "HDFCBANK",
  "ICICIBANK",
  "SBIN",
  "AXISBANK",
  "KOTAKBANK",
  "INFY",
  "TCS",
  "LT",
  "ITC",
  "BHARTIARTL",
  "BAJFINANCE",
  "MARUTI",
  "M&M",
  "SUNPHARMA",
  "HINDUNILVR",
  "TATASTEEL",
  "NTPC",
] as const;
/** Between one underlying and the next in a scan: NSE refuses an address that asks fast. */
const SCAN_GAP_MS = 1200;
const CONTRACT_GAP_MS = 450;

export type Pick = { regime: Regime; why: string; plan: Plan };
export type Scanned = { underlying: string; pick?: Pick; failed?: string };

/** An option position's state against the rule that closes it: half of the most it can make, half of the most it can lose. */
export type Managed = {
  underlying: string;
  expiry: string;
  gain: number;
  target: number;
  stop: number;
  due: "target" | "stop" | null;
};

/** The option positions of `view` by underlying and expiry, each with where it stands; those with a leg unpriced are left out. */
export function managedOf(view: {
  holdings: readonly { key: string; quantity: number; average: number; price: number | null }[];
}): Managed[] {
  const groups = new Map<
    string,
    { underlying: string; expiry: string; legs: Leg[]; cost: number; value: number }
  >();
  const unpriced = new Set<string>();
  for (const holding of view.holdings) {
    const contract = contractOf(holding.key);
    if (!contract) continue;
    const id = `${contract.underlying} ${contract.expiry}`;
    if (holding.price === null) unpriced.add(id);
    const group = groups.get(id) ?? {
      underlying: contract.underlying,
      expiry: contract.expiry,
      legs: [],
      cost: 0,
      value: 0,
    };
    group.legs.push({ kind: contract.kind, strike: contract.strike, quantity: holding.quantity });
    group.cost += holding.average * holding.quantity;
    group.value += (holding.price ?? holding.average) * holding.quantity;
    groups.set(id, group);
  }
  return [...groups].flatMap(([id, { underlying, expiry, legs, cost, value }]) => {
    if (unpriced.has(id)) return [];
    const { least, most } = boundsOf(legs);
    // A position with no limit to its loss is not one of these strategies: it is left to its owner.
    if (!Number.isFinite(least)) return [];
    const gain = value - cost;
    const target = EXITS.target * (Number.isFinite(most) ? most - cost : cost);
    const stop = -EXITS.stop * (cost - least);
    return [
      {
        underlying,
        expiry,
        gain,
        target,
        stop,
        due:
          target > 0 && gain >= target
            ? ("target" as const)
            : stop < 0 && gain <= stop
              ? ("stop" as const)
              : null,
      },
    ];
  });
}

/** What the watcher opens by itself: how many positions, and how much of the account one may lose at most. */
export const OPENING = { atOnce: 4, aDay: 2, risk: 0.015 };

/**
 * The picks of a scan worth opening by themselves, best first: tradable now, on an underlying with no options held,
 * the worst case within `budget` rupees, and the options clearly dear or cheap against the real moves (a "fair"
 * price gives no reason to sell or buy them). Best is the furthest from fair.
 */
export function openable(found: readonly Scanned[], held: ReadonlySet<string>, budget: number): Pick[] {
  const edge = ({ regime }: Pick) =>
    regime.implied && regime.realised ? Math.abs(Math.log(regime.implied / regime.realised)) : 0;
  return found
    .flatMap((one) => (one.pick ? [one.pick] : []))
    .filter(({ regime, plan }) => {
      const worst = plan.mostLoss + plan.charges;
      return (
        !plan.problem &&
        !held.has(plan.underlying) &&
        regime.options !== "fair" &&
        worst > 0 &&
        worst <= budget &&
        (plan.mostGain === null || plan.mostGain > plan.charges)
      );
    })
    .sort((a, b) => edge(b) - edge(a));
}

export const strategyOf = (id: string): Strategy => {
  const found = STRATEGIES.find((one) => one.id === id.toLowerCase());
  if (!found)
    throw new PaperRefusal(
      `There is no option strategy "${id}"; there are ${STRATEGIES.map((one) => one.id).join(", ")}.`,
    );
  return found;
};

export class OptionDesk {
  private readonly nse: NseClient;
  private readonly now: () => Date;
  private readonly history: ReturnType<typeof yahooIndiaProvider>["capabilities"]["priceHistory"];

  /** Where the history of expired contracts is kept: it never changes, so it is asked for once. */
  private readonly keep: string | undefined;
  /** One request for a contract's history at a time, this far apart: NSE refuses an address that asks fast. */
  private line: Promise<unknown> = Promise.resolve();

  constructor(options: { fetch?: typeof globalThis.fetch; now?: () => Date; home?: string } = {}) {
    this.keep = options.home && !options.fetch ? join(options.home, "cache", "contracts") : undefined;
    this.now = options.now ?? (() => new Date());
    this.nse = new NseClient(options.fetch);
    this.history = yahooIndiaProvider({
      nse: this.nse,
      now: this.now,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }).capabilities.priceHistory;
  }

  chain(underlying: string, expiry?: string, signal?: AbortSignal): Promise<OptionChain> {
    return optionChain(this.nse, underlying, { expiry }, signal ? { signal } : {});
  }

  /** The chain of the first expiry at least `days` away, or of `expiry`. */
  async plan(
    strategy: Strategy,
    underlying: string,
    { expiry, days = 3, lots = 1 }: { expiry?: string | undefined; days?: number; lots?: number },
    signal?: AbortSignal,
  ): Promise<Plan> {
    let chain = await this.chain(underlying, expiry, signal);
    if (!expiry) {
      const from = indianDay(this.now().getTime() + days * DAY_MS);
      const later = chain.expiries.find((one) => one >= from);
      if (later && later !== chain.expiry) chain = await this.chain(underlying, later, signal);
    }
    return planOf(strategy, chain, lots);
  }

  /** What a test of the past reads: the underlying's closes, its past expiries, and each contract's days. */
  private async past(given: string, months: number, days: number, signal?: AbortSignal, lead = 120) {
    const underlying = underlyingName(given);
    const call = signal ? { signal } : {};
    const today = indianDay(this.now().getTime());
    // Further back than the first entry, so that the averages of the day of a choice have their history.
    const from = indianDay(this.now().getTime() - (months * 30.5 + days + 5) * DAY_MS);
    const key = INDICES[underlying] ?? `XNSE:${underlying}`;
    const bars = await this.history?.daily?.(
      key,
      { from: indianDay(Date.parse(from) - lead * DAY_MS), to: today },
      call,
    );
    // A share's closes are restated for later splits, which its old strikes are not: such expiries find no price and are left out.
    const closes = new Map<string, number>(
      (bars?.bars ?? []).flatMap((bar) => (bar.close ? [[bar.date, bar.close] as const] : [])),
    );
    if (closes.size < 20)
      throw new DataError("no_data", `no daily prices of ${underlying}`, { source: "Yahoo" });
    const index = Boolean(INDICES[underlying]);
    const years = Array.from({ length: Number(today.slice(0, 4)) - Number(from.slice(0, 4)) + 1 }, (_, k) =>
      String(Number(from.slice(0, 4)) + k),
    );
    const listed = await Promise.all(
      years.map((year) =>
        this.nse.json<{ expiresDts?: string[] }>(
          `historicalOR/meta/foCPV/expireDts?instrument=${index ? "OPTIDX" : "OPTSTK"}&symbol=${encodeURIComponent(underlying)}&year=${year}`,
          call,
          DAY_MS / 2,
        ),
      ),
    );
    const expiries = listed
      .flatMap((one) => one.expiresDts ?? [])
      .flatMap((one) => dayOfNse(one) ?? [])
      .filter((one) => one >= from && one < today);
    if (!expiries.length)
      throw new DataError("no_data", `${underlying} has no past option expiries on NSE`, { source: "NSE" });
    const read = new Map<string, Promise<PastDay[]>>();
    const history = (contract: Contract, start: string): Promise<PastDay[]> => {
      signal?.throwIfAborted();
      const id = `${contractKey(contract)} ${start}`;
      let rows = read.get(id);
      if (!rows) {
        rows = this.contract(contract, start);
        read.set(id, rows);
      }
      return rows;
    };
    return { underlying, closes, expiries, history };
  }

  /** `strategy` over the expiries of the last `months`, each opened `days` before. */
  async test(
    strategy: Strategy,
    given: string,
    months: number,
    days: number,
    signal?: AbortSignal,
  ): Promise<PastResult> {
    const { underlying, closes, expiries, history } = await this.past(given, months, days, signal);
    return testStrategy(strategy, underlying, expiries, days, closes, history);
  }

  /** The past `months` replayed as if live: the strategy chosen on each entry day, followed day by day. */
  async replay(given: string, months: number, days: number, signal?: AbortSignal): Promise<Replay> {
    const { underlying, closes, expiries, history } = await this.past(given, months, days, signal);
    return replay(underlying, expiries, days, closes, history);
  }

  /** A past contract's days from `start` to its expiry, from disk when they were read before. */
  private async contract(contract: Contract, start: string): Promise<PastDay[]> {
    const file = this.keep
      ? join(this.keep, `${contractKey(contract).replace(/[^A-Za-z0-9&_.-]/g, "_")}_${start}.json`)
      : undefined;
    if (file) {
      const kept = await fs.readFile(file, "utf8").then(
        (text) => JSON.parse(text) as PastDay[],
        () => undefined,
      );
      if (kept) return kept;
    }
    const asked = this.line.then(async () => {
      await new Promise((resolve) => setTimeout(resolve, CONTRACT_GAP_MS));
      return contractDays(this.nse, contract, start, contract.expiry);
    });
    this.line = asked.catch(() => undefined);
    const rows = (await asked).map(({ date, close, settle, underlying: price, lot }) => ({
      date,
      close,
      settle,
      underlying: price,
      ...(lot ? { lot } : {}),
    }));
    // Only what has an end is kept: a contract read before its expiry would miss its last days.
    if (file && rows.some((row) => row.date === contract.expiry)) {
      await fs.mkdir(this.keep as string, { recursive: true });
      await fs.writeFile(file, JSON.stringify(rows)).catch(() => undefined);
    }
    return rows;
  }

  /** The volatility risk premium over the past `months`: see vrp.ts. */
  async vrp(given: string, months: number, days: number, signal?: AbortSignal): Promise<VrpStudy> {
    const { underlying, closes, expiries, history } = await this.past(given, months, days, signal, 400);
    return vrpStudy(underlying, expiries, days, closes, history);
  }

  /** The strategy for the market as it is now, planned on the first expiry at least `days` away (or `expiry`). */
  async pick(
    given: string,
    { expiry, days = 5, lots = 1 }: { expiry?: string | undefined; days?: number; lots?: number },
    signal?: AbortSignal,
  ): Promise<Pick> {
    const underlying = underlyingName(given);
    const now = this.now().getTime();
    const bars = await this.history?.daily?.(
      INDICES[underlying] ?? `XNSE:${underlying}`,
      { from: indianDay(now - 150 * DAY_MS), to: indianDay(now) },
      signal ? { signal } : {},
    );
    const closes = (bars?.bars ?? []).flatMap((bar) => (bar.close ? [bar.close] : []));
    if (closes.length < 60)
      throw new DataError("no_data", `too few daily prices of ${underlying}`, { source: "Yahoo" });
    let chain = await this.chain(underlying, expiry, signal);
    if (!expiry) {
      const from = indianDay(now + days * DAY_MS);
      const later = chain.expiries.find((one) => one >= from);
      if (later && later !== chain.expiry) chain = await this.chain(underlying, later, signal);
    }
    const both = chain.rows.filter((row) => middleOf(row.call) && middleOf(row.put));
    const strike = nearest(
      both.map((row) => row.strike),
      chain.spot,
    );
    const row = both.find((one) => one.strike === strike);
    const straddle = row ? (middleOf(row.call) as number) + (middleOf(row.put) as number) : null;
    const left = (Date.parse(`${chain.expiry}T10:00:00Z`) - Date.parse(chain.at)) / DAY_MS;
    // The chain's price is the price of now; the daily closes end at the last session.
    const regime = regimeOf([...closes.slice(0, -1), chain.spot], straddle, left);
    const { strategy, why } = choose(regime);
    return { regime, why, plan: planOf(strategy, chain, lots) };
  }

  /** The strategy chosen for each of `underlyings` as the market is now, one after another. */
  async scan(underlyings: readonly string[], signal?: AbortSignal): Promise<Scanned[]> {
    const found: Scanned[] = [];
    for (const [i, given] of underlyings.entries()) {
      signal?.throwIfAborted();
      if (i) await new Promise((resolve) => setTimeout(resolve, SCAN_GAP_MS));
      const underlying = underlyingName(given);
      try {
        found.push({ underlying, pick: await this.pick(underlying, {}, signal) });
      } catch (error) {
        if (!(error instanceof DataError || error instanceof PaperRefusal)) throw error;
        found.push({ underlying, failed: error.message });
        // Refused: asking for the rest would only prolong it.
        if (error instanceof DataError && (error.details.status === 403 || error.kind === "rate_limited"))
          break;
      }
    }
    return found;
  }

  /**
   * Close the paper account's option positions that have reached half of the most they can make, or lost half of
   * the most they can lose. Only while the market is open, and never one with an order still waiting.
   */
  async manage(broker: PaperBroker, by: "user" | "agent"): Promise<string[]> {
    const view = await broker.view();
    if (!view.session.open) return [];
    const money = (value: number) =>
      `${value < 0 ? "-" : ""}₹${Math.abs(Math.round(value)).toLocaleString("en-IN")}`;
    const done: string[] = [];
    const closed = new Set<string>();
    for (const one of managedOf(view)) {
      if (!one.due || closed.has(one.underlying)) continue;
      if (view.account.open.some((order) => contractOf(order.key)?.underlying === one.underlying)) continue;
      closed.add(one.underlying);
      done.push(
        `options on ${one.underlying} (${one.expiry}) are at ${money(one.gain)}, past their ${one.due} of ${money(one.due === "target" ? one.target : one.stop)}: closing`,
      );
      const { done: steps } = await this.close(broker, one.underlying, by);
      done.push(...steps.map((step) => `  ${step}`));
    }
    return done;
  }

  /**
   * Scan `underlyings` and open on paper the best picks the account has room for: at most OPENING.aDay now and
   * OPENING.atOnce held in all, each risking no more than OPENING.risk of the account. Only while the market is open.
   */
  async open(
    broker: PaperBroker,
    underlyings: readonly string[],
    by: "user" | "agent",
    signal?: AbortSignal,
  ): Promise<string[]> {
    const before = await broker.view();
    if (!before.session.open) return [];
    const held = new Set(before.holdings.flatMap((one) => contractOf(one.key)?.underlying ?? []));
    const room = Math.min(OPENING.aDay, OPENING.atOnce - held.size);
    if (room <= 0) return [`options: ${held.size} positions are held already; none opened`];
    const found = await this.scan(underlyings, signal);
    const read = found.filter((one) => one.pick).length;
    const picks = openable(found, held, before.equity * OPENING.risk);
    const done = [
      `options: scanned ${read} of ${underlyings.length}; ${picks.length} worth opening${picks.length ? ` (${picks.map((one) => one.plan.underlying).join(", ")})` : ""}`,
    ];
    let opened = 0;
    for (const pick of picks) {
      if (opened >= room) break;
      try {
        // Planned again on the prices of this moment: the scan took a minute.
        const fresh = await this.pick(pick.plan.underlying, {}, signal);
        if (
          fresh.plan.strategy.id !== pick.plan.strategy.id ||
          !openable([{ underlying: fresh.plan.underlying, pick: fresh }], held, before.equity * OPENING.risk)
            .length
        )
          continue;
        const { done: steps } = await this.trade(broker, fresh.plan, by, `auto: ${fresh.plan.strategy.name}`);
        done.push(
          `  opened ${fresh.plan.strategy.name} on ${fresh.plan.underlying} (${fresh.plan.expiry}), because ${fresh.why}`,
          ...steps.map((step) => `    ${step}`),
        );
        opened++;
      } catch (error) {
        if (!(error instanceof DataError || error instanceof PaperRefusal)) throw error;
        done.push(`  ${pick.plan.underlying} not opened: ${error.message}`);
      }
    }
    return done;
  }

  /** Place `plan` in the paper account: what is bought first, so that what is sold is covered. */
  async trade(
    broker: PaperBroker,
    plan: Plan,
    by: "user" | "agent",
    reason?: string,
  ): Promise<{ done: string[]; view: View }> {
    if (plan.problem) throw new PaperRefusal(`${plan.strategy.name} cannot be traded now: ${plan.problem}.`);
    const done: string[] = [];
    let view: View | undefined;
    for (const [i, one] of plan.legs.entries()) {
      const symbol = contractKey(one.contract).slice(4);
      try {
        const placed = await broker.place({
          symbol,
          side: one.side === "buy" ? "BUY" : "SELL",
          quantity: plan.lots,
          strategy: plan.strategy.id,
          reason: reason ?? plan.strategy.name,
          by,
        });
        view = placed.view;
        done.push(`${one.side} ${plan.lots} lot ${symbol} (${placed.order.id})`);
      } catch (error) {
        if (!(error instanceof PaperRefusal || error instanceof DataError)) throw error;
        // What is in place so far has a limit to its loss, as each leg was checked; the rest is not placed.
        done.push(
          `${one.side} ${symbol}: NOT placed (${error.message})${i ? "; the legs before it stand, so look at the account" : ""}`,
        );
        break;
      }
    }
    return { done, view: view ?? (await broker.view()) };
  }

  /** Close every option of `underlying` held in the paper account: those sold first. */
  async close(
    broker: PaperBroker,
    given: string,
    by: "user" | "agent",
  ): Promise<{ done: string[]; view: View }> {
    const underlying = underlyingName(given);
    let view = await broker.view();
    const held = [...view.account.positions.values()]
      .flatMap((one) => {
        const contract = contractOf(one.key);
        return contract?.underlying === underlying ? [{ ...one, contract }] : [];
      })
      .sort((a, b) => a.quantity - b.quantity);
    const done: string[] = [];
    // Orders still waiting: those that sell first, so that none is left without its cover.
    const waiting = view.account.open
      .filter((one) => contractOf(one.key)?.underlying === underlying)
      .sort((a, b) => Number(b.side === "SELL") - Number(a.side === "SELL"));
    for (const order of waiting) {
      view = await broker.cancel(order.id);
      done.push(`cancelled ${order.id} (${order.side.toLowerCase()} ${order.key.slice(4)})`);
    }
    if (!held.length && !waiting.length)
      throw new PaperRefusal(`The account holds no options on ${underlying}.`);
    for (const one of held) {
      const symbol = one.key.slice(4);
      const lot = view.holdings.find((holding) => holding.key === one.key)?.lot;
      try {
        // Stops and targets of what is being closed would otherwise sell it twice.
        for (const order of view.account.open.filter((open) => open.key === one.key))
          view = await broker.cancel(order.id);
        const side = one.quantity < 0 ? "BUY" : "SELL";
        const placed = await broker.place({
          symbol,
          side,
          quantity: Math.abs(one.quantity) / (lot ?? 1),
          reason: "closed",
          by,
        });
        view = placed.view;
        done.push(`${side.toLowerCase()} ${symbol} (${placed.order.id})`);
      } catch (error) {
        if (!(error instanceof PaperRefusal || error instanceof DataError)) throw error;
        done.push(`${symbol}: NOT closed (${error.message})`);
      }
    }
    return { done, view };
  }
}
