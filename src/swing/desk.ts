// SPDX-License-Identifier: Apache-2.0
/** The shares swing rules look at, their prices, today's signals, and following a rule in the paper account. */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { HOME_BENCHMARK } from "../contracts/market.js";
import type { DailyBars, DataProvider } from "../data/capabilities.js";
import { DataError } from "../data/errors.js";
import { NseClient } from "../data/india/http.js";
import { companies } from "../data/india/nse.js";
import { NseMcp, officialDailyWanted } from "../data/india/nsemcp.js";
import { csvRows } from "../data/india/parse.js";
import { yahooIndiaProvider } from "../data/india/yahoo.js";
import { type PaperBroker, PaperRefusal, type View } from "../paper/broker.js";
import { closesOn, indianDay } from "../paper/session.js";
import { backtest, type Curve, type Member, type Result } from "./backtest.js";
import { FILTERS, type Filter, filtered } from "./candles.js";
import { type Facts, type Soundness, soundness } from "./fundamentals.js";
import { CHOSEN, type Config, ensembleNow, nameOf, panelOf, regimeOn } from "./portfolio.js";
import { type Prices, RULES, type Rule, SIZING, sharesFor, sma, strengthOf } from "./rules.js";
import { readStocks } from "./stocks.js";
import { bayesian, pairs, type RotationNow, rotation, rotationNow } from "./systems.js";
import { type Luck, luckOf, mostTraded, type WalkYear, walkForward } from "./walk.js";

const LISTS = {
  nifty50: "https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv",
  nifty100: "https://nsearchives.nseindia.com/content/indices/ind_nifty100list.csv",
  nifty200: "https://nsearchives.nseindia.com/content/indices/ind_nifty200list.csv",
} as const;
/** Every share NSE lists in its main series. */
const ALL = "https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv";
/** An index's shares with the user's own added; `all`: every listed share; `mine`: the user's own only. */
export type Universe = keyof typeof LISTS | "top200" | "all" | "mine";
export const UNIVERSES: [Universe, ...Universe[]] = [
  "nifty50",
  "nifty100",
  "nifty200",
  "top200",
  "all",
  "mine",
];
/** The lists read from every listed share. */
const wide = (universe: Universe) => universe === "all" || universe === "top200";
/** Among all listed shares a rule buys only one that trades this much a day (rupees, 20-session average) at this price. */
export const TRADABLE = { turnover: 5e7, price: 20, sessions: 20 } as const;

/** Whether the share traded enough in the sessions up to `i` for an order of this account's size to fill. */
export function tradable(p: Prices, i: number): boolean {
  if (i + 1 < TRADABLE.sessions || (p.close[i] as number) < TRADABLE.price) return false;
  let sum = 0;
  for (let k = i + 1 - TRADABLE.sessions; k <= i; k++)
    sum += (p.close[k] as number) * (p.volume[k] as number);
  return sum / TRADABLE.sessions >= TRADABLE.turnover;
}

/** `rule`, buying only what is tradable on the day of its signal. */
export function liquid(rule: Rule): Rule {
  return {
    ...rule,
    read(prices) {
      const reading = rule.read(prices);
      return {
        entry: (i) => (tradable(prices, i) ? reading.entry(i) : null),
        exit: (i, since) => reading.exit(i, since),
      };
    },
  };
}

const DAY_MS = 86_400_000;
const AT_ONCE = 8;
const KEEP_MS = 30 * 60_000;
/** Calendar days of prices before the first signal: enough for a 200-session average. */
const LEAD_DAYS = 320;

export type Signal = {
  rule: string;
  symbol: string;
  name: string;
  date: string;
  close: number;
  stop: number;
  why: string;
  strength: number;
};
export type SystemRun = {
  from: string;
  to: string;
  shares: number;
  rows: { id: string; kind: "rule" | "system"; daily: number[] }[];
  bayes: { daily: number[]; weights: { id: string; weight: number }[] };
  held: Curve | undefined;
  index: Curve | undefined;
};
/** The strategy name on the orders of the monthly portfolio. */
export const PORTFOLIO = "portfolio";
/** A holding is left alone while it is within this of its part; and this much of the account is kept in cash. */
const BAND = 0.25;
const KEPT_BACK = 0.03;
export type PortfolioNow = {
  date: string;
  /** How many of the configurations have their regime on. */
  on: number;
  configs: string[];
  targets: { symbol: string; name: string; weight: number; close: number }[];
};
export type Scan = {
  /** The session whose close the signals are from. */
  date: string;
  marketUp: boolean;
  read: number;
  missing: string[];
  signals: Signal[];
};
type Loaded = { shares: Prices[]; index: Prices; missing: string[] };

/** A rule by its id; "breakout+candles" and "breakout+nobear" are the rule filtered by candlestick patterns. */
export const ruleOf = (id: string): Rule => {
  const [base = "", filter] = id.toLowerCase().split("+");
  const rule = RULES.find((one) => one.id === base);
  if (!rule || (filter !== undefined && !FILTERS.includes(filter as Filter)))
    throw new PaperRefusal(
      `There is no swing rule "${id}"; there are ${RULES.map((one) => one.id).join(", ")}, each also with +${FILTERS.join(" or +")} (as in breakout+candles).`,
    );
  return filter ? filtered(rule, filter as Filter) : rule;
};
/** Whether `word` names a rule, filtered or not. */
export const isRule = (word: string): boolean => {
  const [base, filter, more] = word.toLowerCase().split("+");
  return (
    more === undefined &&
    RULES.some((one) => one.id === base) &&
    (filter === undefined || FILTERS.includes(filter as Filter))
  );
};

export class SwingDesk {
  private readonly nse: NseClient;
  private readonly history: DataProvider["capabilities"]["priceHistory"];
  private readonly profiles: DataProvider["capabilities"]["profiles"];
  private readonly checked = new Map<string, Promise<Soundness>>();
  /** Where daily prices are kept between runs; none in a test. */
  private readonly keep: string | undefined;
  private readonly kept = new Map<string, { until: number; loaded: Promise<Loaded> }>();

  /** Where the user's own list of shares is kept; without it there is none. */
  private readonly home: string | undefined;

  /** NSE's own daily prices, used before Yahoo's for the lists of an index and the user's own; null when not used. */
  private readonly official: NseMcp | null;

  constructor(
    options: {
      fetch?: typeof globalThis.fetch;
      now?: () => Date;
      home?: string;
      /** Given a fetch of its own (a test), NSE's servers are used only when handed in here. */
      official?: NseMcp | null;
    } = {},
  ) {
    this.home = options.home;
    this.keep = options.home && !options.fetch ? join(options.home, "cache", "daily") : undefined;
    this.official =
      options.official !== undefined
        ? options.official
        : options.fetch || !officialDailyWanted()
          ? null
          : new NseMcp(globalThis.fetch, options.home ? join(options.home, "cache", "nse-daily") : undefined);
    this.now = options.now ?? (() => new Date());
    this.nse = new NseClient(options.fetch);
    const yahoo = yahooIndiaProvider({
      nse: this.nse,
      now: this.now,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }).capabilities;
    this.history = yahoo.priceHistory;
    this.profiles = yahoo.profiles;
  }

  /** The daily prices of one share, with the year before `sessions` that the averages need. */
  prices(symbol: string, sessions: number, signal?: AbortSignal): Promise<Prices> {
    const name = symbol.toUpperCase().replace(/^(XNSE|NSE):/, "");
    return this.pricesOf(name, `XNSE:${name}`, Math.round((sessions + 210) * 1.5), signal);
  }

  /**
   * Whether the company behind `symbol` is sound by today's figures (see fundamentals.ts). When the figures cannot
   * be read, the share is let through and the reason says so: a source's failure is no verdict on a company.
   */
  sound(symbol: string, signal?: AbortSignal): Promise<Soundness> {
    const known = this.checked.get(symbol);
    if (known) return known;
    const asked = (async (): Promise<Soundness> => {
      try {
        const read = await this.profiles?.profile?.(`XNSE:${symbol}`, signal ? { signal } : {});
        if (!read) return { sound: true, why: "no figures to check" };
        return soundness((read as { data?: Facts }).data ?? (read as Facts));
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        this.checked.delete(symbol);
        return { sound: true, why: `figures could not be read (${error.message})` };
      }
    })();
    this.checked.set(symbol, asked);
    return asked;
  }
  private readonly now: () => Date;

  async scan(rules: readonly Rule[], universe: Universe, signal?: AbortSignal): Promise<Scan> {
    const { shares, index, missing } = await this.load(universe, LEAD_DAYS + 60, signal);
    const used = universe === "all" ? rules.map(liquid) : rules;
    const date = index.dates.at(-1) as string;
    const member = universe === "top200" ? mostTraded(shares) : undefined;
    const average = sma(index.close, 200).at(-1);
    const marketUp = Boolean(average && (index.close.at(-1) as number) > average);
    const signals = shares.flatMap((prices) => {
      const i = prices.dates.length - 1;
      // A share with no price for the day has no signal of that day.
      if (prices.dates[i] !== date || (member && !member(prices.symbol, date))) return [];
      return used.flatMap((rule): Signal[] => {
        const entry = rule.read(prices).entry(i);
        return entry
          ? [
              {
                rule: rule.id,
                symbol: prices.symbol,
                name: prices.name,
                date,
                close: prices.close[i] as number,
                stop: Math.round(entry.stop * 100) / 100,
                why: entry.why,
                strength: strengthOf(prices, i),
              },
            ]
          : [];
      });
    });
    signals.sort((a, b) => b.strength - a.strength);
    return { date, marketUp, read: shares.length, missing, signals };
  }

  async test(
    rule: Rule,
    universe: Universe,
    years: number,
    signal?: AbortSignal,
  ): Promise<Result & { missing: string[] }> {
    const { shares, index, missing } = await this.load(
      universe,
      Math.round(years * 365.25) + LEAD_DAYS,
      signal,
    );
    const from = indianDay(this.now().getTime() - years * 365.25 * DAY_MS);
    const member = universe === "top200" ? mostTraded(shares) : undefined;
    return {
      ...backtest(
        universe === "all" ? liquid(rule) : rule,
        member ? shares.filter((one) => member.ever.has(one.symbol)) : shares,
        index,
        from,
        1_000_000,
        member ? { member } : {},
      ),
      missing,
    };
  }

  /** Every rule over the same shares and years, each with how far its result can be trusted. */
  async compare(
    rules: readonly Rule[],
    universe: Universe,
    years: number,
    signal?: AbortSignal,
  ): Promise<{ result: Result; luck: Luck | null }[]> {
    const results: Result[] = [];
    for (const rule of rules) results.push(await this.test(rule, universe, years, signal));
    const ratios = results.flatMap((one) => luckOf(one.daily)?.sharpe ?? []);
    return results.map((result) => ({ result, luck: luckOf(result.daily, ratios) }));
  }

  /**
   * Every rule and every whole-portfolio system over the same shares and years, as the value of ₹1 day by day, with
   * the Bayesian allocation among them, the list held and the index.
   */
  async systems(universe: Universe, years: number, signal?: AbortSignal): Promise<SystemRun> {
    const { shares, index } = await this.load(universe, Math.round(years * 365.25) + LEAD_DAYS + 200, signal);
    const from = indianDay(this.now().getTime() - years * 365.25 * DAY_MS);
    const ranked = universe === "top200" ? mostTraded(shares) : undefined;
    const used = ranked ? shares.filter((one) => ranked.ever.has(one.symbol)) : shares;
    const member: Member = ranked ?? (() => true);
    const calendar = index.dates.filter((date) => date >= from);
    let any: Result | undefined;
    const rows: SystemRun["rows"] = [];
    // A rule's account of ₹1 buys no whole share: the rules are run on ₹10 lakh and scaled.
    for (const [k, rule] of RULES.entries()) {
      const result = backtest(
        universe === "all" ? liquid(rule) : rule,
        used,
        index,
        from,
        1_000_000,
        ranked ? { member } : {},
      );
      any = result;
      rows[k] = { id: rule.id, kind: "rule", daily: result.daily.map((value) => value / 1_000_000) };
      signal?.throwIfAborted();
    }
    rows.push({ id: "rotation", kind: "system", daily: rotation(used, index, calendar, member) });
    rows.push({ id: "pairs", kind: "system", daily: pairs(used, calendar, member) });
    const mixed = bayesian(rows.map((one) => one.daily));
    return {
      from: calendar[0] as string,
      to: calendar.at(-1) as string,
      shares: used.length,
      rows,
      bayes: {
        daily: mixed.curve,
        weights: rows.map((one, k) => ({ id: one.id, weight: mixed.weights[k] as number })),
      },
      held: any?.held,
      index: any?.index,
    };
  }

  /** The configurations of the monthly portfolio: the account's own when the lab wrote them, else those built in. */
  private async configs(): Promise<readonly Config[]> {
    if (!this.home) return CHOSEN;
    return fs.readFile(join(this.home, "paper", "portfolio.json"), "utf8").then(
      (text) => {
        const read = (JSON.parse(text) as { configs?: Config[] }).configs;
        return read?.length ? read : CHOSEN;
      },
      () => CHOSEN,
    );
  }

  /** What the monthly portfolio holds for the next session: the chosen configurations in equal parts. */
  async portfolio(signal?: AbortSignal): Promise<PortfolioNow> {
    const { shares, index } = await this.load("top200", LEAD_DAYS + 420, signal);
    const panel = panelOf(index.dates, index.close, shares, mostTraded(shares));
    const configs = await this.configs();
    const u = panel.calendar.length - 1;
    const targets = [...ensembleNow(panel, configs)]
      .map(([k, weight]) => {
        const share = panel.shares[k] as (typeof panel.shares)[number];
        return { symbol: share.symbol, name: share.name, weight, close: share.fill[u] as number };
      })
      .sort((a, b) => b.weight - a.weight);
    return {
      date: panel.calendar[u] as string,
      on: configs.filter((config) => regimeOn(panel, config, u)).length,
      configs: configs.map(nameOf),
      targets,
    };
  }

  /**
   * Bring the paper account to the monthly portfolio: what it bought before and no longer holds is sold, and each
   * share is bought or trimmed to its part when it is further than a quarter from it. Shares bought otherwise are
   * left alone. Told line by line.
   */
  async rebalance(
    broker: PaperBroker,
    by: "user" | "agent",
    signal?: AbortSignal,
  ): Promise<{ done: string[]; view: View }> {
    const now = await this.portfolio(signal);
    let view = await broker.view();
    const done = [
      `portfolio from the close of ${now.date}: ${now.targets.length} shares, ${(now.targets.reduce((sum, one) => sum + one.weight, 0) * 100).toFixed(0)}% of the account; the regime is on for ${now.on} of ${now.configs.length} configurations`,
    ];
    const attempt = async (what: string, work: () => Promise<{ view: View }>) => {
      try {
        view = (await work()).view;
        done.push(what);
      } catch (error) {
        if (!(error instanceof PaperRefusal || error instanceof DataError)) throw error;
        done.push(`${what}: not done (${error.message})`);
      }
    };
    const { account, equity } = view;
    const waiting = (key: string) => account.open.some((order) => order.key === key);
    const mine = new Map<string, number>();
    for (const [key, position] of account.positions) {
      const bought = account.trades.findLast((one) => one.key === key && one.side === "BUY");
      if (bought?.order.strategy === PORTFOLIO) mine.set(key, position.quantity);
    }
    const wanted = new Map(
      now.targets.map((one) => [
        `XNSE:${one.symbol}`,
        { ...one, quantity: Math.floor((one.weight * (1 - KEPT_BACK) * equity) / one.close) },
      ]),
    );
    // Sales first: they free the money the purchases need.
    for (const [key, quantity] of mine) {
      const want = wanted.get(key)?.quantity ?? 0;
      const symbol = key.replace(/^XNSE:/, "");
      if (waiting(key)) continue;
      if (!want)
        await attempt(`sell ${symbol}: no longer in the portfolio`, () =>
          broker.exit(symbol, "left the portfolio", by),
        );
      else if (quantity > want * (1 + BAND))
        await attempt(`trim ${symbol} by ${quantity - want}`, () =>
          broker.place({
            symbol,
            side: "SELL",
            quantity: quantity - want,
            strategy: PORTFOLIO,
            reason: "portfolio: back to its part",
            by,
          }),
        );
    }
    for (const [key, one] of wanted) {
      signal?.throwIfAborted();
      // A part under 1% of the account is not worth an order's charges: it stays in cash.
      if (waiting(key) || !one.quantity || one.weight < 0.01) continue;
      const held = account.positions.get(key)?.quantity ?? 0;
      // A share held for another reason is not added to.
      if (held && !mine.has(key)) continue;
      if (held >= one.quantity * (1 - BAND)) continue;
      await attempt(
        `buy ${one.quantity - held} ${one.symbol} (${(one.weight * 100).toFixed(1)}% of the account)`,
        () =>
          broker.place({
            symbol: one.symbol,
            side: "BUY",
            quantity: one.quantity - held,
            strategy: PORTFOLIO,
            reason: `portfolio: ${(one.weight * 100).toFixed(1)}% of the account`,
            by,
          }),
      );
    }
    if (done.length === 1) done.push("nothing to change: every holding is within a quarter of its part");
    return { done, view };
  }

  /** What the momentum rotation would hold now on `universe`. */
  async rotation(universe: Universe, signal?: AbortSignal): Promise<RotationNow> {
    const { shares, index } = await this.load(universe, LEAD_DAYS + 420, signal);
    return rotationNow(shares, index, universe === "top200" ? mostTraded(shares) : () => true);
  }

  /** The rules chosen on three years and judged on the next, year after year (see walkForward). */
  async walk(
    rules: readonly Rule[],
    universe: Universe,
    years: number,
    signal?: AbortSignal,
  ): Promise<WalkYear[]> {
    const { shares, index } = await this.load(universe, Math.round(years * 365.25) + LEAD_DAYS, signal);
    const from = indianDay(this.now().getTime() - years * 365.25 * DAY_MS);
    const member = universe === "top200" ? mostTraded(shares) : undefined;
    return walkForward(
      universe === "all" ? rules.map(liquid) : rules,
      member ? shares.filter((one) => member.ever.has(one.symbol)) : shares,
      index,
      from,
      3,
      member,
    );
  }

  /** Positions of the paper account that a rule bought and now says to sell, by the last close. */
  async exits(view: View, signal?: AbortSignal): Promise<{ symbol: string; rule: string; why: string }[]> {
    const found: { symbol: string; rule: string; why: string }[] = [];
    const owned = ownedBy(view);
    const latest = owned.length
      ? (await this.pricesOf("NIFTY", HOME_BENCHMARK, 30, signal)).dates.at(-1)
      : undefined;
    for (const { symbol, key, rule, since } of owned) {
      const prices = await this.pricesOf(symbol, key, LEAD_DAYS + 60, signal, latest);
      const i = prices.dates.length - 1;
      const start = prices.dates.findIndex((date) => date >= since);
      const why = start >= 0 ? rule.read(prices).exit(i, start) : null;
      if (why) found.push({ symbol, rule: rule.id, why });
    }
    return found;
  }

  /** Follow `rule` in the paper account: sell what it says to sell, buy its new signals. Told line by line. */
  async follow(
    broker: PaperBroker,
    rule: Rule,
    universe: Universe,
    by: "user" | "agent",
    signal?: AbortSignal,
    /** Asked before each purchase; a signal it turns down is not bought. */
    vet?: (signal: Signal) => Promise<{ buy: boolean; why: string }>,
  ): Promise<{ done: string[]; view: View; date: string }> {
    let view = await broker.view();
    const done: string[] = [];
    const attempt = async (what: string, work: () => Promise<{ view: View }>) => {
      try {
        view = (await work()).view;
        done.push(what);
      } catch (error) {
        if (!(error instanceof PaperRefusal || error instanceof DataError)) throw error;
        done.push(`${what}: not done (${error.message})`);
      }
    };
    for (const { symbol, why, rule: id } of await this.exits(view, signal)) {
      const leaving = view.account.open.some(
        (one) => one.side === "SELL" && one.type === "MARKET" && one.key === `XNSE:${symbol}`,
      );
      if (id === rule.id && !leaving)
        await attempt(`sell ${symbol}: ${why}`, () => broker.exit(symbol, why, by));
    }
    const scan = await this.scan([rule], universe, signal);
    if (!scan.marketUp) done.push("no new purchases: the NIFTY 50 is below its 200-day average");
    for (const one of scan.marketUp ? scan.signals : []) {
      signal?.throwIfAborted();
      const key = `XNSE:${one.symbol}`;
      const { positions, open, limits } = view.account;
      if (positions.has(key) || open.some((order) => order.key === key)) continue;
      const taken =
        ownedBy(view).length + open.filter((order) => order.side === "BUY" && order.strategy).length;
      if (taken >= SIZING.most) {
        done.push(`no more purchases: ${SIZING.most} swing positions is the most`);
        break;
      }
      const quantity = sharesFor(
        view.equity,
        one.close,
        one.stop,
        Math.min(SIZING.position, limits.position / 100),
      );
      if (!quantity) continue;
      const verdict = await vet?.(one);
      if (verdict && !verdict.buy) {
        done.push(`skip ${one.symbol} (${rule.id} signal): ${verdict.why}`);
        continue;
      }
      if (verdict) done.push(`${one.symbol} reviewed: ${verdict.why}`);
      await attempt(`buy ${quantity} ${one.symbol}, stop ${one.stop}: ${one.why}`, () =>
        broker.place({
          symbol: one.symbol,
          side: "BUY",
          quantity,
          stop: one.stop,
          strategy: rule.id,
          reason: `${rule.id}: ${one.why}`,
          by,
        }),
      );
    }
    if (!done.length) done.push(`nothing to do: no ${rule.id} signal at the close of ${scan.date}`);
    return { done, view, date: scan.date };
  }

  private async load(universe: Universe, days: number, signal?: AbortSignal): Promise<Loaded> {
    const own = this.home ? await readStocks(this.home) : undefined;
    const key = `${universe} ${days} ${this.lastSession()} ${JSON.stringify(own)}`;
    const found = this.kept.get(key);
    if (found && found.until > Date.now()) return found.loaded;
    const loaded = this.read(universe, days, signal);
    this.kept.set(key, { until: Date.now() + KEEP_MS, loaded });
    loaded.catch(() => this.kept.delete(key));
    return loaded;
  }

  private async read(universe: Universe, days: number, signal?: AbortSignal): Promise<Loaded> {
    const call = signal ? { signal } : {};
    const own = this.home ? await readStocks(this.home) : { added: [], blocked: [] };
    const listed =
      universe === "mine"
        ? []
        : wide(universe)
          ? csvRows(await this.nse.document(ALL, call)).flatMap((row) => {
              const field = (name: string) => (row[name] ?? row[` ${name}`] ?? "").trim();
              return field("SYMBOL") && field("SERIES") === "EQ"
                ? [{ symbol: field("SYMBOL"), name: field("NAME OF COMPANY") || field("SYMBOL") }]
                : [];
            })
          : csvRows(await this.nse.document(LISTS[universe], call)).flatMap((row) =>
              row.Symbol && row.Series === "EQ"
                ? [{ symbol: row.Symbol, name: row["Company Name"] ?? row.Symbol }]
                : [],
            );
    const members = [
      ...listed,
      ...own.added
        .filter((symbol) => !listed.some((one) => one.symbol === symbol))
        .map((symbol) => ({ symbol, name: symbol })),
    ].filter((one) => !own.blocked.includes(one.symbol));
    if (!members.length)
      throw new PaperRefusal(`Your own list is empty; add shares with: stocks add RELIANCE TCS`);
    const index = await this.pricesOf("NIFTY", HOME_BENCHMARK, days, signal);
    // All listed shares are too many to ask NSE's server for one by one: those come from Yahoo.
    const latest = wide(universe) ? undefined : index.dates.at(-1);
    const shares: Prices[] = [];
    const missing: string[] = [];
    const queue = [...members];
    const work = async () => {
      for (let one = queue.shift(); one; one = queue.shift()) {
        signal?.throwIfAborted();
        try {
          shares.push({
            ...(await this.pricesOf(one.symbol, `XNSE:${one.symbol}`, days, signal, latest)),
            name: one.name,
          });
        } catch (error) {
          if (!(error instanceof DataError)) throw error;
          missing.push(one.symbol);
        }
      }
    };
    await Promise.all(Array.from({ length: wide(universe) ? AT_ONCE * 2 : AT_ONCE }, work));
    if (shares.length < members.length / 2)
      throw new DataError(
        "unavailable",
        `prices came for only ${shares.length} of ${members.length} shares`,
        { source: "Yahoo" },
      );
    // In the list's order, whichever answered first, so that the same prices always give the same result.
    shares.sort((a, b) => a.symbol.localeCompare(b.symbol));
    return { shares, index, missing: missing.sort() };
  }

  /**
   * NSE's own daily prices of a share, adjusted for splits and bonuses, when they reach `latest` (the last session
   * the index has); null when they do not, or cannot be read. Until the bhavcopy is out in the evening, the day's
   * bar is NSE's live quote as it stands after the close.
   */
  private async officialOf(symbol: string, from: string, latest: string): Promise<Prices | null> {
    if (!this.official) return null;
    try {
      const bars = await this.official.daily(symbol, from, latest);
      if ((bars.at(-1)?.date ?? "") < latest) {
        const live = await this.official.quote(symbol);
        if (!live.at || indianDay(Date.parse(live.at)) !== latest || !live.open || !live.high || !live.low)
          return null;
        bars.push({
          date: latest,
          open: live.open,
          high: live.high,
          low: live.low,
          close: live.price,
          volume: live.volume ?? 0,
        });
      }
      return pricesFrom(
        symbol,
        { bars: bars.map((bar) => ({ ...bar, revision: "final" as const })) },
        this.lastSession(),
      );
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      return null;
    }
  }

  /** A share's daily prices: NSE's own when `latest` is given and they reach it, Yahoo's otherwise. */
  private async pricesOf(
    symbol: string,
    key: string,
    days: number,
    signal?: AbortSignal,
    latest?: string,
  ): Promise<Prices> {
    const now = this.now().getTime();
    // A day past today: the source leaves out the day its range ends on.
    const to = indianDay(now + DAY_MS);
    if (latest && key.startsWith("XNSE:")) {
      const official = await this.officialOf(symbol, indianDay(now - days * DAY_MS), latest);
      if (official) return official;
    }
    // What was read for this session is kept on disk: a long test over every share is not asked for twice.
    const session = this.lastSession();
    const file = this.keep ? join(this.keep, `${key.replace(/[^A-Za-z0-9&_.-]/g, "_")}.json`) : undefined;
    if (file) {
      const kept = await fs.readFile(file, "utf8").then(
        (text) => JSON.parse(text) as { made?: number; session: string; days: number; prices: Prices },
        () => undefined,
      );
      if (kept && kept.made === 2 && kept.session === session && kept.days >= days) return kept.prices;
    }
    const answer = await this.history?.daily?.(
      key,
      { from: indianDay(now - days * DAY_MS), to },
      signal ? { signal } : {},
    );
    if (!answer) throw new DataError("not_configured", "no source of daily prices", { source: "Yahoo" });
    const prices = pricesFrom(symbol, answer, session);
    if (file) {
      await fs.mkdir(this.keep as string, { recursive: true });
      await fs.writeFile(file, JSON.stringify({ made: 2, session, days, prices })).catch(() => undefined);
    }
    return prices;
  }

  /** Those of `symbols` that NSE does not list as shares or funds. */
  async unknown(symbols: readonly string[]): Promise<string[]> {
    const listed = new Set((await companies(this.nse)).map((one) => one.symbol));
    return symbols.filter((symbol) => !listed.has(symbol));
  }

  /** The last day whose session has ended, a quarter of an hour ago at least. */
  lastSession(): string {
    const now = this.now().getTime();
    const today = indianDay(now);
    return now >= closesOn(today) + 15 * 60_000 ? today : indianDay(now - DAY_MS);
  }
}

/** Whole sessions up to `through`; one with a price missing is left out. */
export function pricesFrom(symbol: string, answer: Pick<DailyBars, "bars">, through: string): Prices {
  const prices: Prices = {
    symbol,
    name: symbol,
    dates: [],
    open: [],
    high: [],
    low: [],
    close: [],
    volume: [],
  };
  for (const { date, open, high, low, close, volume } of answer.bars) {
    if (date > through || !open || !high || !low || !close) continue;
    prices.dates.push(date);
    prices.open.push(open);
    prices.high.push(high);
    prices.low.push(low);
    prices.close.push(close);
    prices.volume.push(volume ?? 0);
  }
  if (!prices.dates.length)
    throw new DataError("no_data", `no daily prices of ${symbol}`, { source: "Yahoo" });
  return prices;
}

/** The shares held that a rule bought, with the day of the purchase. */
export function ownedBy({ account }: View): { symbol: string; key: string; rule: Rule; since: string }[] {
  return [...account.positions.keys()].flatMap((key) => {
    const bought = account.trades.findLast((one) => one.key === key && one.side === "BUY");
    // A rule filtered by candles sells as the rule itself does.
    const rule = RULES.find((one) => one.id === bought?.order.strategy?.split("+")[0]);
    return bought && rule
      ? [{ symbol: key.replace(/^XNSE:/, ""), key, rule, since: indianDay(Date.parse(bought.at)) }]
      : [];
  });
}
