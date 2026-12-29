// SPDX-License-Identifier: Apache-2.0
/**
 * A broker that trades virtual money at real prices: NSE and BSE shares, bought for delivery and sold when
 * held, and NSE options, bought or written when their loss has a limit. Every use first brings the account up to date from the bars that traded since the last one, so orders
 * fill as they would have while nobody was looking. It has no way to reach a real broker.
 */
import { join } from "node:path";
import { intrinsic } from "../compute/options.js";
import { homeKey } from "../contracts/market.js";
import { contractKey, contractOf, isOption } from "../contracts/option.js";
import { DataError } from "../data/errors.js";
import { Lock, LogWriter, readLog } from "../store/index.js";
import {
  type Account,
  accountOf,
  DEFAULT_LIMITS,
  type Event,
  type Limits,
  type Order,
  type OrderType,
} from "./book.js";
import { deliveryCharges, exerciseTax, optionCharges, type Side } from "./charges.js";
import { type Bar, type Fill, fillIn, firstFill, slipped } from "./fills.js";
import { marginOf, optionRiskOf } from "./margin.js";
import type { PaperMarket, Price } from "./market.js";
import { closesOn, indianDay, opensOn, sessionFrom } from "./session.js";

/** An order or a setting the account refuses, in words for whoever gave it. */
export class PaperRefusal extends Error {
  override readonly name = "PaperRefusal";
}

export type OrderRequest = {
  symbol: string;
  side: "BUY" | "SELL";
  /** Shares; for an option, lots. */
  quantity: number;
  type?: OrderType;
  price?: number | undefined;
  validity?: "DAY" | "GTC" | undefined;
  stop?: number | undefined;
  target?: number | undefined;
  reason?: string | undefined;
  strategy?: string | undefined;
  by: "user" | "agent";
};
export type Holding = {
  key: string;
  name: string;
  quantity: number;
  average: number;
  /** Null when no source has one now; the holding is then valued at what it cost. */
  price: number | null;
  value: number;
  gain: number;
  /** Units in a lot, for an option. */
  lot?: number;
};
export type View = {
  account: Account;
  holdings: Holding[];
  equity: number;
  available: number;
  /** Cash set aside for the worst the written options can do, and the most all options can still lose. */
  margin: number;
  optionRisk: number;
  benchmark: number | null;
  /** The session under way, or the next. */
  session: { open: boolean; date: string };
  /** What happened since the account was last looked at. */
  news: string[];
};

/** A corporate action and the moment it took effect. */
type Effect = { ex: string; at: string; type: string; value: number | null };

const FILE = "account.jsonl";
/** A quote older than this does not fill an order as if it were now. */
const FRESH_MS = 20 * 60_000;
const WAIT_MS = 30_000;
/** How far from the last price a limit or a trigger may be: the exchange's widest daily band. */
const BAND = 0.2;
const rupees = (value: number) =>
  `₹${value.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const symbolOf = (key: string) => key.replace(/^(XNSE|NFO):/, "").replace(/^XBOM:/, "BSE:");
/** The charges on an order of `value` rupees; `dp` is whether a sale of shares bears the depository's fee. */
const chargesOn = (key: string, side: Side, value: number, dp = false) =>
  isOption(key) ? optionCharges(side, value) : deliveryCharges(side, value, venueOf(key), dp).total;
const expiresAt = (key: string) => {
  const contract = contractOf(key);
  return contract ? closesOn(contract.expiry) : Number.POSITIVE_INFINITY;
};
const venueOf = (key: string) => (key.startsWith("XBOM:") ? "XBOM" : "XNSE");
const isBefore = (a: string, b: string) => Date.parse(a) < Date.parse(b);

export class PaperBroker {
  private readonly dir: string;

  constructor(
    home: string,
    private readonly market: PaperMarket,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.dir = join(home, "paper");
  }

  /** Open an account with `cash` rupees; one already open is kept. */
  open(cash: number): Promise<Account> {
    return this.held(async () => {
      if (!(cash >= 1000 && cash <= 1e10))
        throw new PaperRefusal("Start with between ₹1,000 and ₹1,000 crore.");
      if (accountOf(await this.events()))
        throw new PaperRefusal("A paper account is already open; reset it to start over.");
      await this.write({ kind: "opened", at: this.stamp(), cash, limits: DEFAULT_LIMITS });
      return accountOf(await this.events()) as Account;
    });
  }

  /** Put the account's book aside (it stays beside, dated) so that a new one can be opened. */
  reset(): Promise<string> {
    return this.held(async () => {
      const { rename } = await import("node:fs/promises");
      const kept = `account-${this.stamp().replace(/[:.]/g, "-")}.jsonl`;
      try {
        await rename(join(this.dir, FILE), join(this.dir, kept));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          throw new PaperRefusal("No paper account is open.");
        throw error;
      }
      return kept;
    });
  }

  setLimits(change: Partial<Limits>): Promise<Limits> {
    return this.held(async () => {
      const account = this.opened(await this.events());
      const limits = { ...account.limits, ...change };
      if (!(limits.position > 0 && limits.position <= 100))
        throw new PaperRefusal("position is a percentage from 0 to 100.");
      if (!(limits.dailyLoss > 0 && limits.dailyLoss <= 100))
        throw new PaperRefusal("daily-loss is a percentage from 0 to 100.");
      if (!(limits.options >= 0 && limits.options <= 100))
        throw new PaperRefusal("options is a percentage from 0 to 100.");
      if (!(Number.isInteger(limits.orders) && limits.orders > 0))
        throw new PaperRefusal("orders is a whole number above 0.");
      await this.write({ kind: "limits", at: this.stamp(), limits });
      return limits;
    });
  }

  view(): Promise<View> {
    return this.held(async () => {
      const news = await this.update();
      return this.look(news);
    });
  }

  place(request: OrderRequest): Promise<{ order: Order; view: View }> {
    return this.held(async () => {
      this.opened(await this.events());
      const news = await this.update();
      const order = await this.checked(request, await this.look(news));
      await this.write({ kind: "placed", at: this.stamp(), order });
      news.push(...(await this.fillNow(order.id)));
      return { order, view: await this.look(news) };
    });
  }

  /** A stop, a target or both for what is held: alternatives when both, in place of any resting sales. */
  protect(
    symbol: string,
    levels: { stop?: number | undefined; target?: number | undefined },
    by: Order["by"],
  ): Promise<View> {
    return this.held(async () => {
      const key = keyOf(symbol);
      this.opened(await this.events());
      const news = await this.update();
      const account = this.opened(await this.events());
      const held = account.positions.get(key);
      if (!held) throw new PaperRefusal(`The account holds no ${symbolOf(key)}.`);
      if (held.quantity < 0)
        throw new PaperRefusal(
          `${symbolOf(key)} is sold short; buy it back to end it. A stop or target is for what is bought.`,
        );
      const { price } = await this.market.price(key);
      checkLevels(price, levels);
      const at = this.stamp();
      const replaced: Event[] = account.open
        .filter((one) => one.key === key && one.side === "SELL")
        .map((one) => ({
          kind: "closed",
          at,
          order: one.id,
          status: "cancelled",
          why: "replaced by a new stop or target",
        }));
      await this.write(...replaced, ...this.protection(account, key, held.quantity, levels, at, by));
      return this.look(news);
    });
  }

  /** Sell all that is held of a share at the market, in place of its stop and target. */
  exit(symbol: string, reason: string, by: Order["by"]): Promise<{ order: Order; view: View }> {
    return this.held(async () => {
      const key = keyOf(symbol);
      this.opened(await this.events());
      const news = await this.update();
      const account = this.opened(await this.events());
      const held = account.positions.get(key);
      if (!held || held.quantity < 0) throw new PaperRefusal(`The account holds no ${symbolOf(key)}.`);
      const at = this.stamp();
      const order: Order = {
        id: nextId(account),
        key,
        side: "SELL",
        quantity: held.quantity,
        type: "MARKET",
        validity: "DAY",
        reason,
        by,
      };
      await this.write(
        ...account.open
          .filter((one) => one.key === key && one.side === "SELL")
          .map((one): Event => ({ kind: "closed", at, order: one.id, status: "cancelled", why: reason })),
        { kind: "placed", at, order },
      );
      news.push(...(await this.fillNow(order.id)));
      return { order, view: await this.look(news) };
    });
  }

  cancel(id: string): Promise<View> {
    return this.held(async () => {
      this.opened(await this.events());
      const news = await this.update();
      const order = this.opened(await this.events()).open.find((one) => one.id === id.toUpperCase());
      if (!order) throw new PaperRefusal(`No open order is called ${id}.`);
      await this.write({
        kind: "closed",
        at: this.stamp(),
        order: order.id,
        status: "cancelled",
        why: "cancelled on request",
      });
      return this.look(news);
    });
  }

  // The rules an order has to pass -----------------------------------------------------------------

  private async checked(request: OrderRequest, view: View): Promise<Order> {
    const { account } = view;
    const key = keyOf(request.symbol);
    const { side, quantity, type = "MARKET", price, stop, target } = request;
    const name = symbolOf(key);
    if (!Number.isInteger(quantity) || quantity <= 0)
      throw new PaperRefusal(`The quantity is a whole number of ${isOption(key) ? "lots" : "shares"}.`);
    if (type !== "MARKET" && !(price !== undefined && price > 0))
      throw new PaperRefusal(`A ${type.toLowerCase()} order needs a price.`);
    const quote = await this.market.price(key);
    if (!quote.option && type !== "MARKET" && Math.abs((price as number) / quote.price - 1) > BAND)
      throw new PaperRefusal(
        `${rupees(price as number)} is more than 20% from the last price of ${name}, ${rupees(quote.price)}: an exchange would refuse it.`,
      );
    if (type === "STOP" && side === "SELL" && (price as number) >= quote.price)
      throw new PaperRefusal(`A stop to sell goes below the last price, ${rupees(quote.price)}.`);
    if (type === "STOP" && side === "BUY" && (price as number) <= quote.price)
      throw new PaperRefusal(`A stop to buy goes above the last price, ${rupees(quote.price)}.`);
    const today = indianDay(this.now().getTime());
    const placedToday = account.placed.filter((one) => indianDay(Date.parse(one.at)) === today).length;
    if (placedToday >= account.limits.orders)
      throw new PaperRefusal(`The account's limit of ${account.limits.orders} orders a day is reached.`);

    const touch = side === "BUY" ? quote.option?.ask : quote.option?.bid;
    const expected = type === "MARKET" ? (touch ?? slipped({ side, key }, quote.price)) : (price as number);
    const value = expected * quantity;
    let opens = false;
    if (quote.option) {
      opens = this.checkedOption(view, key, side, quantity * quote.option.lot, expected, { stop, target });
      if (opens) this.checkLoss(view, today);
    } else if (side === "SELL") {
      if (stop !== undefined || target !== undefined)
        throw new PaperRefusal(
          "A stop and a target go with a purchase, or with protect for shares already held.",
        );
      const held = account.positions.get(key)?.quantity ?? 0;
      const free = held - promised(account, key);
      if (quantity > free)
        throw new PaperRefusal(
          held
            ? `${free} of the ${held} ${name} held are free to sell; open sell orders hold the rest (cancel them first).`
            : `The account holds no ${name}; it does not sell short.`,
        );
    } else {
      checkLevels(expected, { stop, target }, true);
      const cost = value + deliveryCharges("BUY", value, venueOf(key), false).total;
      if (cost > view.available)
        throw new PaperRefusal(`This needs ${rupees(cost)}; ${rupees(view.available)} is available.`);
      const now = view.holdings.find((one) => one.key === key)?.value ?? 0;
      const waiting = account.open
        .filter((one) => one.key === key && one.side === "BUY")
        .reduce((sum, one) => sum + one.quantity * (one.price ?? quote.price), 0);
      const share = ((now + waiting + value) / view.equity) * 100;
      if (share > account.limits.position)
        throw new PaperRefusal(
          `This would make ${name} ${share.toFixed(1)}% of the account; its limit is ${account.limits.position}%. At most ${Math.max(0, Math.floor(((account.limits.position / 100) * view.equity - now - waiting) / expected))} shares fit.`,
        );
      this.checkLoss(view, today);
    }
    const protect = { ...(stop !== undefined ? { stop } : {}), ...(target !== undefined ? { target } : {}) };
    return {
      id: nextId(account),
      key,
      side,
      quantity: quantity * (quote.option?.lot ?? 1),
      type,
      ...(quote.option ? { lot: quote.option.lot, opens } : {}),
      ...(request.strategy ? { strategy: request.strategy } : {}),
      ...(price !== undefined && type !== "MARKET" ? { price } : {}),
      validity: request.validity ?? (type === "STOP" ? "GTC" : "DAY"),
      ...(Object.keys(protect).length ? { protect } : {}),
      ...(request.reason ? { reason: request.reason } : {}),
      by: request.by,
    };
  }

  /** No new positions on a day the account has already lost its limit. */
  private checkLoss({ account, equity }: View, today: string): void {
    const before = account.marks.filter((mark) => indianDay(Date.parse(mark.at)) < today).at(-1)?.equity;
    const loss = before ? (1 - equity / before) * 100 : 0;
    if (loss >= account.limits.dailyLoss)
      throw new PaperRefusal(
        `The account is down ${loss.toFixed(1)}% since the day before; at ${account.limits.dailyLoss}% it stops buying until the next day.`,
      );
  }

  /** Whether an option order may be placed; true when it opens a position, false when it closes one. */
  private checkedOption(
    view: View,
    key: string,
    side: Side,
    units: number,
    expected: number,
    levels: { stop?: number | undefined; target?: number | undefined },
  ): boolean {
    const { account, equity, available } = view;
    const name = symbolOf(key);
    if (expiresAt(key) <= this.now().getTime()) throw new PaperRefusal(`${name} has expired.`);
    const held = account.positions.get(key)?.quantity ?? 0;
    const signed = side === "BUY" ? units : -units;
    const value = expected * units;
    const charges = optionCharges(side, value);
    if (side === "SELL" && (levels.stop !== undefined || levels.target !== undefined))
      throw new PaperRefusal("A stop and a target go with an option bought, not with one sold.");
    if (held * signed < 0) {
      if (levels.stop !== undefined || levels.target !== undefined)
        throw new PaperRefusal(`This buys back ${name}, sold before: there is nothing left to protect.`);
      const waiting = side === "SELL" ? promised(account, key) : closing(account, key);
      const free = Math.abs(held) - waiting;
      if (units > free)
        throw new PaperRefusal(
          `${free} of the ${Math.abs(held)} units of ${name} are free to close; open orders hold the rest. Close a position before opening the opposite one.`,
        );
      if (side === "BUY" && value + charges > available + this.freed(account, key, units))
        throw new PaperRefusal(`This needs ${rupees(value + charges)}; ${rupees(available)} is available.`);
      if (side === "SELL") {
        // What open orders already buy back no longer needs this cover.
        const after = withLeg([...account.positions.values(), ...buyingBack(account)], key, signed);
        if (marginOf(after) > account.cash + value - charges)
          throw new PaperRefusal(`${name} covers an option you sold: buy that one back first.`);
      }
      return false;
    }
    if (side === "BUY") checkLevels(expected, levels, true);
    const pending = [...account.positions.values(), ...opening(account)];
    const after = withLeg(pending, key, signed);
    const margin = marginOf(after);
    if (side === "SELL") {
      const mine = contractOf(key)?.underlying;
      const resting = account.open.find(
        (one) => one.side === "SELL" && one.opens !== true && contractOf(one.key)?.underlying === mine,
      );
      // A stop that sold the cover would leave this one bare.
      if (resting)
        throw new PaperRefusal(
          `${symbolOf(resting.key)} has a stop or target (${resting.id}); cancel it first, as that option would cover this one.`,
        );
    }
    if (!Number.isFinite(margin))
      throw new PaperRefusal(
        `Selling ${name} alone can lose without limit, and the paper account does not do that. Buy a further call of the same or a later expiry first (a spread).`,
      );
    const needed = value * (side === "BUY" ? 1 : -1) + charges + Math.max(0, margin - view.margin);
    if (needed > available)
      throw new PaperRefusal(
        `This needs ${rupees(needed)}${margin > view.margin ? " (the most the sold options can lose is set aside)" : ""}; ${rupees(available)} is available.`,
      );
    const prices = new Map<string, number>(view.holdings.map((one) => [one.key, one.price ?? one.average]));
    for (const one of account.open)
      if (one.opens && one.price && !prices.has(one.key)) prices.set(one.key, one.price);
    prices.set(key, expected);
    const risk = (optionRiskOf(after, (one) => prices.get(one) ?? 0) / equity) * 100;
    if (risk > account.limits.options && risk > (view.optionRisk / equity) * 100)
      throw new PaperRefusal(
        `With this, options could lose ${risk.toFixed(1)}% of the account; its limit is ${account.limits.options}%.`,
      );
    return true;
  }

  /** The cash set aside that buying back `units` of an option sold would free. */
  private freed(account: Account, key: string, units: number): number {
    const held = [...account.positions.values()];
    return Math.max(0, marginOf(held) - marginOf(withLeg(held, key, units)));
  }

  private protection(
    account: Account,
    key: string,
    quantity: number,
    { stop, target }: { stop?: number | undefined; target?: number | undefined },
    at: string,
    by: Order["by"],
  ): Event[] {
    const first = Number(nextId(account).slice(1));
    const group = `G${first}`;
    const orders: Order[] = [];
    const rest = { key, side: "SELL" as const, quantity, validity: "GTC" as const, group, by };
    if (stop !== undefined)
      orders.push({ id: `P${first}`, type: "STOP", price: stop, reason: "stop", ...rest });
    if (target !== undefined)
      orders.push({
        id: `P${first + orders.length}`,
        type: "LIMIT",
        price: target,
        reason: "target",
        ...rest,
      });
    return orders.map((order) => ({ kind: "placed", at, order }));
  }

  // Keeping up with the market ---------------------------------------------------------------------

  /** Everything that happened to the account since it was last looked at, written down; told in a few words. */
  private async update(): Promise<string[]> {
    const news: string[] = [];
    const account = accountOf(await this.events());
    if (!account) return news;
    const actions = await this.actions(account, news);
    const holidays = await this.holidays();
    // A fill can place a stop and a target, which can fill in turn.
    for (let round = 0; round < 10; round++) {
      const { open } = this.opened(await this.events());
      let changed = false;
      const groups = new Map<string, (typeof open)[number][]>();
      for (const order of open) {
        const name = order.group ?? order.id;
        groups.set(name, [...(groups.get(name) ?? []), order]);
      }
      const found: { order: Order; at: string; price: number; basis: string }[] = [];
      for (const orders of groups.values()) {
        const [order] = orders;
        if (!order) continue;
        // A split not known of would make its price look like a fall: the order waits.
        const effects = actions.get(order.key);
        if (!effects) continue;
        const session = sessionFrom(Date.parse(order.at), holidays);
        const ends = Math.min(
          order.validity === "DAY" ? session.closes : Number.POSITIVE_INFINITY,
          expiresAt(order.key),
        );
        let bars: Bar[];
        try {
          bars = beforeSplits(await this.market.bars(order.key, order.at), order.at, effects);
        } catch (error) {
          if (!(error instanceof DataError)) throw error;
          news.push(
            `${symbolOf(order.key)}: its prices could not be read, so order ${order.id} was not checked (${error.message})`,
          );
          continue;
        }
        const hit = firstFill(
          orders,
          bars.filter((bar) => Date.parse(bar.start) < ends),
        );
        if (hit) found.push({ order: hit.order, ...hit.fill });
        // Half an hour later, so that the last bars have come in.
        else if (this.now().getTime() > ends + 30 * 60_000) {
          await this.write({
            kind: "closed",
            at: new Date(ends).toISOString(),
            order: order.id,
            status: "expired",
            why: "the session ended",
          });
          news.push(`order ${order.id} (${symbolOf(order.key)}) expired unfilled`);
          changed = true;
        }
      }
      for (const { order, ...fill } of found.sort(
        // Options sold come after those bought: what covers a short is in place before it, and stays until it is gone.
        (a, b) =>
          Number(sellsOption(a.order)) - Number(sellsOption(b.order)) || Date.parse(a.at) - Date.parse(b.at),
      )) {
        news.push(await this.fill(order, fill));
        changed = true;
      }
      if (!changed) break;
    }
    // After the fills: what was held on an ex-date is known only now.
    await this.takeActions(actions, news);
    await this.settle(news);
    for (const order of this.opened(await this.events()).open)
      if (actions.has(order.key)) news.push(...(await this.fillNow(order.id, holidays)));
    return news;
  }

  /** Options that have expired, at what the exchange settled their underlying at. */
  private async settle(news: string[]): Promise<void> {
    const { positions, open } = this.opened(await this.events());
    for (const { key, quantity } of positions.values()) {
      const contract = contractOf(key);
      const ended = expiresAt(key);
      // An order not checked yet may have closed it before it expired.
      if (!contract || ended > this.now().getTime() || open.some((one) => one.key === key)) continue;
      let final: number | null = null;
      try {
        final = await this.market.settlement(key);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
      }
      if (final === null) {
        news.push(`${symbolOf(key)} has expired; its settlement price is not out yet`);
        continue;
      }
      const value = Math.round(intrinsic(contract.kind, contract.strike, final) * 100) / 100;
      const charges = quantity > 0 ? exerciseTax(value * quantity) : 0;
      await this.write({ kind: "settled", at: new Date(ended).toISOString(), key, value, charges });
      news.push(
        `${symbolOf(key)} expired at ${rupees(value)} a unit (${contract.underlying} settled at ${rupees(final)})`,
      );
    }
  }

  /** Fill order `id` at the price of this moment, when the market is open and the price says so. */
  private async fillNow(id: string, known?: ReadonlySet<string>): Promise<string[]> {
    const now = this.now().getTime();
    const session = sessionFrom(now, known ?? (await this.holidays()));
    const order = this.opened(await this.events()).open.find((one) => one.id === id);
    if (!session.open || !order) return [];
    let quote: Price;
    try {
      quote = await this.market.price(order.key);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      return [];
    }
    // Yesterday's price, or one that stopped moving, is not one to trade at.
    if (!quote.at || quote.day !== session.date || now - Date.parse(quote.at) > FRESH_MS) return [];
    const { price } = quote;
    const fill = quote.option
      ? touchFill(order, quote.option, this.stamp())
      : fillIn(order, { start: this.stamp(), open: price, high: price, low: price, close: price });
    if (!fill) return [];
    return [
      await this.fill(order, { ...fill, basis: order.type === "MARKET" ? "the price now" : fill.basis }),
    ];
  }

  private async fill(order: Order, fill: { at: string; price: number; basis: string }): Promise<string> {
    const account = this.opened(await this.events());
    const name = symbolOf(order.key);
    const value = fill.price * order.quantity;
    const day = indianDay(Date.parse(fill.at));
    const soldAlready = account.trades.some(
      (one) => one.side === "SELL" && one.key === order.key && indianDay(Date.parse(one.at)) === day,
    );
    const charges = chargesOn(order.key, order.side, value, !soldAlready);
    const refuse = async (why: string) => {
      await this.write({ kind: "closed", at: fill.at, order: order.id, status: "rejected", why });
      return `order ${order.id} (${name}) was rejected: ${why}`;
    };
    const held = [...account.positions.values()];
    if (isOption(order.key)) {
      const signed = order.side === "BUY" ? order.quantity : -order.quantity;
      const now = account.positions.get(order.key)?.quantity ?? 0;
      if (!order.opens && (now * signed >= 0 || Math.abs(signed) > Math.abs(now)))
        return refuse("the position it closes is no longer held");
      if (order.opens && now * signed < 0) return refuse("the opposite position is held");
      const margin = marginOf(withLeg(held, order.key, signed));
      if (!Number.isFinite(margin)) return refuse("it would leave a sold option without cover");
      if (margin > account.cash - fill.price * signed - charges)
        return refuse("there is not the cash to set aside for its worst case");
    } else if (order.side === "BUY" && value + charges > account.cash - marginOf(held))
      return refuse("the price moved past the cash there is");
    else if (order.side === "SELL" && order.quantity > (account.positions.get(order.key)?.quantity ?? 0))
      return refuse("the shares are no longer held");
    await this.write(
      { kind: "filled", at: fill.at, order: order.id, price: fill.price, charges, basis: fill.basis },
      ...account.open
        .filter((one) => order.group !== undefined && one.group === order.group && one.id !== order.id)
        .map(
          (one): Event => ({
            kind: "closed",
            at: fill.at,
            order: one.id,
            status: "cancelled",
            why: `${order.id} filled instead`,
          }),
        ),
    );
    if (order.protect) {
      const after = this.opened(await this.events());
      await this.write(
        ...this.protection(after, order.key, order.quantity, order.protect, fill.at, order.by),
      );
    }
    return `${order.side === "BUY" ? "bought" : "sold"} ${order.quantity} ${name} at ${rupees(fill.price)} (${order.id}, ${fill.basis})`;
  }

  /** Corporate actions that took effect since the account began, of every share it has dealt in. */
  private async actions(account: Account, news: string[]): Promise<Map<string, Effect[]>> {
    const today = indianDay(this.now().getTime());
    const found = new Map<string, Effect[]>();
    const keys = new Set([...account.trades.map((one) => one.key), ...account.open.map((one) => one.key)]);
    for (const key of keys) {
      try {
        const effects = (await this.market.actions(key)).flatMap(({ ex, type, value }) => {
          // Whoever held the shares when the ex-date's session opened has the right to it.
          const at = new Date(opensOn(ex) - 60_000).toISOString();
          return ex > today || isBefore(at, account.openedAt) ? [] : [{ ex, at, type, value }];
        });
        found.set(key, effects);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        // A share NSE does not list has none here; any other failure leaves it open whether there were some.
        if (error.kind === "no_data" || error.kind === "unsupported") found.set(key, []);
        else
          news.push(
            `${symbolOf(key)}: corporate actions could not be read, so its orders were not checked this time (${error.message})`,
          );
      }
    }
    return found;
  }

  /** Dividends, splits and bonuses written down once each, for what was held when they took effect. */
  private async takeActions(actions: ReadonlyMap<string, readonly Effect[]>, news: string[]): Promise<void> {
    for (const [key, effects] of actions) {
      for (const [i, { ex, at, type, value }] of effects.entries()) {
        const events = await this.events();
        const { open } = this.opened(events);
        // Two alike on one day (a split and a bonus, say) are two: as many as are listed get written.
        const alike = (one: Event) =>
          "key" in one &&
          one.key === key &&
          one.at === at &&
          (one.kind === "notice"
            ? one.text === type
            : one.kind === "split"
              ? type === "split" && one.ratio === value
              : one.kind === "dividend" && type === "dividend" && one.perShare === value);
        const nth = effects
          .slice(0, i)
          .filter((one) => one.at === at && one.type === type && one.value === value);
        const known = events.filter(alike).length > nth.length;
        if (known) continue;
        const until = accountOf([...events.filter((one) => !isBefore(at, one.at))]);
        const quantity = until?.positions.get(key)?.quantity ?? 0;
        if (type === "split" && value) {
          const stale = open.filter((one) => one.key === key && isBefore(one.at, at));
          if (!quantity && !stale.length) continue;
          await this.write(
            ...stale.map(
              (one): Event => ({
                kind: "closed",
                at,
                order: one.id,
                status: "cancelled",
                why: "a split or bonus changed the price",
              }),
            ),
            { kind: "split", at, key, ratio: value },
          );
          news.push(
            `${symbolOf(key)}: split or bonus, ${value} shares for each 1; its open orders were cancelled`,
          );
        } else if (!quantity) continue;
        else if (type === "dividend" && value) {
          await this.write({ kind: "dividend", at, key, perShare: value });
          news.push(`${symbolOf(key)}: dividend of ${rupees(value)} a share, ${rupees(value * quantity)}`);
        } else {
          await this.write({ kind: "notice", at, key, text: type });
          news.push(`${symbolOf(key)}: "${type}" on ${ex} is not worked into the account`);
        }
      }
    }
  }

  /** The account valued at current prices, and the day's value noted for its record. */
  private async look(news: string[]): Promise<View> {
    const account = this.opened(await this.events());
    const now = this.now().getTime();
    const [holdings, benchmark] = await Promise.all([
      Promise.all(
        [...account.positions.values()].map(async ({ key, quantity, average }): Promise<Holding> => {
          const quote = await this.market.price(key).catch((error) => {
            if (error instanceof DataError) return undefined;
            throw error;
          });
          const value = (quote?.price ?? average) * quantity;
          return {
            key,
            name: quote?.name ?? symbolOf(key),
            quantity,
            average,
            price: quote?.price ?? null,
            ...(quote?.option ? { lot: quote.option.lot } : {}),
            value,
            gain: value - average * quantity,
          };
        }),
      ),
      this.market.benchmark(),
    ]);
    // A purchase waiting for the open sets aside what it would cost now.
    const waiting = new Map<string, number>();
    for (const { key, side, type } of account.open)
      if (side === "BUY" && type === "MARKET" && !waiting.has(key)) {
        const quote = await this.market.price(key).catch((error) => {
          if (error instanceof DataError) return undefined;
          throw error;
        });
        waiting.set(key, quote ? (quote.option?.ask ?? slipped({ side, key }, quote.price)) : 0);
      }
    const equity = account.cash + holdings.reduce((sum, one) => sum + one.value, 0);
    const reserved = account.open
      .filter((one) => one.side === "BUY")
      .reduce((sum, one) => {
        const value = one.quantity * (one.price ?? waiting.get(one.key) ?? 0);
        return sum + value + chargesOn(one.key, "BUY", value);
      }, 0);
    const held = [...account.positions.values()];
    const margin = Math.max(marginOf(held), marginOf([...held, ...opening(account)]));
    const optionRisk = optionRiskOf(held, (key) => {
      const one = holdings.find((holding) => holding.key === key);
      return one?.price ?? one?.average ?? 0;
    });
    // One mark a day, and another once its session has closed; none on a price that is missing.
    const last = account.marks.at(-1);
    const today = indianDay(now);
    const closed = now >= closesOn(today);
    const stale =
      !last || indianDay(Date.parse(last.at)) < today || (closed && Date.parse(last.at) < closesOn(today));
    if (stale && holdings.every((one) => one.price !== null)) {
      const mark = { at: this.stamp(), equity, benchmark };
      await this.write({ kind: "mark", ...mark });
      account.marks.push(mark);
    }
    const { open, date } = sessionFrom(now, await this.holidays());
    return {
      account,
      holdings,
      equity,
      available: Math.max(0, account.cash - reserved - margin),
      margin,
      optionRisk,
      benchmark,
      session: { open, date },
      news,
    };
  }

  // The book ---------------------------------------------------------------------------------------

  private stamp(): string {
    return this.now().toISOString();
  }

  private async holidays(): Promise<ReadonlySet<string>> {
    // Without the list a holiday passes for a session, but no price is of that day, so nothing fills.
    return this.market.holidays().catch((error) => {
      if (error instanceof DataError) return new Set<string>();
      throw error;
    });
  }

  private opened(events: readonly Event[]): Account {
    const account = accountOf(events);
    if (!account) throw new PaperRefusal("No paper account is open yet. Open one with: paper start 1000000");
    return account;
  }

  private async events(): Promise<Event[]> {
    try {
      return (await readLog(join(this.dir, FILE))) as Event[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async write(...events: Event[]): Promise<void> {
    if (!events.length) return;
    const log = await LogWriter.open(join(this.dir, FILE));
    try {
      await log.append(...events);
      await log.sync();
    } finally {
      await log.close();
    }
  }

  /** One use of the account at a time, here and in other processes. */
  private async held<T>(work: () => Promise<T>): Promise<T> {
    const path = join(this.dir, `${FILE}.lock`);
    const deadline = Date.now() + WAIT_MS;
    let lock = await Lock.acquire(path);
    while (!(lock instanceof Lock)) {
      if (Date.now() > deadline)
        throw new PaperRefusal("The paper account is in use by another session; try again.");
      await new Promise((resolve) => setTimeout(resolve, 100));
      lock = await Lock.acquire(path);
    }
    try {
      return await work();
    } finally {
      await lock.release();
    }
  }
}

const sellsOption = (order: Order) => isOption(order.key) && order.side === "SELL";

/** What a fill at the current bid or ask would be. */
function touchFill(
  order: Order,
  { bid, ask }: { bid: number | null; ask: number | null },
  at: string,
): Fill | undefined {
  const { type, side, price = 0 } = order;
  const touch = side === "BUY" ? ask : bid;
  if (!touch) return undefined;
  const basis = side === "BUY" ? "the ask" : "the bid";
  if (type === "LIMIT" && (side === "BUY" ? touch > price : touch < price)) return undefined;
  if (type === "STOP" && (side === "BUY" ? touch < price : touch > price)) return undefined;
  return { at, price: touch, basis };
}

/** Positions with `quantity` more of `key`. */
function withLeg(
  held: Iterable<{ key: string; quantity: number }>,
  key: string,
  quantity: number,
): { key: string; quantity: number }[] {
  const all = new Map<string, number>();
  for (const one of [...held, { key, quantity }]) all.set(one.key, (all.get(one.key) ?? 0) + one.quantity);
  return [...all].map(([key, quantity]) => ({ key, quantity }));
}

/** What the open orders that open option positions would add. */
const opening = (account: Account) =>
  account.open
    .filter((one) => one.opens)
    .map(({ key, side, quantity }) => ({ key, quantity: side === "BUY" ? quantity : -quantity }));

/** What the open orders that buy back options sold would add. */
const buyingBack = (account: Account) =>
  account.open
    .filter((one) => one.opens === false && one.side === "BUY")
    .map(({ key, quantity }) => ({ key, quantity }));

/** Units open orders already buy back of an option sold. */
const closing = (account: Account, key: string) =>
  account.open
    .filter((one) => one.key === key && one.side === "BUY" && one.opens === false)
    .reduce((sum, one) => sum + one.quantity, 0);

function keyOf(symbol: string): string {
  const contract = contractOf(symbol);
  if (contract) return contractKey(contract);
  const key = homeKey(symbol.trim().toUpperCase());
  if (!/^(XNSE|XBOM):[A-Z0-9][A-Z0-9&-]*$/.test(key))
    throw new PaperRefusal(
      `${symbol} is not an NSE or BSE share, or an option written like NIFTY-29DEC26-25500-CE; the paper account trades those only.`,
    );
  return key;
}

/**
 * The bars an order placed at `placed` could trade in: those before the first split after it, which cancels it.
 * Yahoo restates earlier prices for later splits; they are put back to what was paid at the time.
 */
function beforeSplits(bars: readonly Bar[], placed: string, effects: readonly Effect[]): Bar[] {
  const splits = effects.filter((one) => one.type === "split" && one.value && isBefore(placed, one.at));
  if (!splits.length) return [...bars];
  const first = Math.min(...splits.map((one) => Date.parse(one.at)));
  const ratio = splits.reduce((product, one) => product * (one.value as number), 1);
  return bars
    .filter((bar) => Date.parse(bar.start) < first)
    .map((bar) => ({
      start: bar.start,
      open: bar.open * ratio,
      high: bar.high * ratio,
      low: bar.low * ratio,
      close: bar.close * ratio,
    }));
}

const nextId = (account: Account) => `P${account.placed.length + 1}`;

/** Shares open sell orders may take; alternatives count once. */
function promised(account: Account, key: string): number {
  const groups = new Map<string, number>();
  for (const one of account.open)
    if (one.key === key && one.side === "SELL") {
      const name = one.group ?? one.id;
      groups.set(name, Math.max(groups.get(name) ?? 0, one.quantity));
    }
  return [...groups.values()].reduce((sum, one) => sum + one, 0);
}

function checkLevels(
  price: number,
  { stop, target }: { stop?: number | undefined; target?: number | undefined },
  optional = false,
): void {
  if (!optional && stop === undefined && target === undefined)
    throw new PaperRefusal("Give a stop, a target, or both.");
  if (stop !== undefined && !(stop > 0 && stop < price))
    throw new PaperRefusal(`The stop goes below ${rupees(price)}.`);
  if (target !== undefined && !(target > price))
    throw new PaperRefusal(`The target goes above ${rupees(price)}.`);
}
