// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Option tactics run on the live tick feed with virtual money, in an account of their own: each watches the
 * underlying minute by minute and the options' bids and asks tick by tick, opens a position whose loss has a limit,
 * and closes it at a gain, a loss, a time, or 15:15. What is bought is paid at the ask and what is sold is given
 * at the bid, as they stood on that tick, with the charges of every order.
 */
import { optionCharges } from "../paper/charges.js";

const IST_MS = 5.5 * 3_600_000;
export const minuteOfDay = (t: number) => Math.floor(((t + IST_MS) % 86_400_000) / 60_000);
const clock = (t: number) => new Date(t + IST_MS).toISOString().slice(11, 19);
/** Minutes of the day: the first and last entries, and when everything is closed. */
export const HOURS = { first: 9 * 60 + 20, last: 15 * 60, flat: 15 * 60 + 15 };
/** Trades a tactic may make in a day, and its rest after one. */
export const PACE = { most: 8, restMs: 5 * 60_000 };

export type Kind = "CE" | "PE";
export type Mark = {
  price: number;
  bid: number | undefined;
  ask: number | undefined;
  iv: number | undefined;
};
type Bar = { high: number; low: number; close: number };

/** The underlying's minutes and the options' last prices, as the ticks build them. */
export class OptionMarket {
  spot = 0;
  readonly marks = new Map<string, Mark>();
  private readonly bars = new Map<number, Bar>();
  private readonly straddles = new Map<number, number>();
  private readonly ivs = new Map<number, number>();

  constructor(readonly strikes: readonly number[]) {}

  /** The session's minutes so far, for a start after the open. */
  seed(bars: readonly { t: number; high: number; low: number; close: number }[]) {
    for (const bar of bars)
      this.bars.set(minuteOfDay(bar.t), { high: bar.high, low: bar.low, close: bar.close });
  }
  spotTick(price: number, now: number) {
    this.spot = price;
    const minute = minuteOfDay(now);
    const bar = this.bars.get(minute);
    if (!bar) this.bars.set(minute, { high: price, low: price, close: price });
    else {
      bar.high = Math.max(bar.high, price);
      bar.low = Math.min(bar.low, price);
      bar.close = price;
    }
  }
  optionTick(strike: number, kind: Kind, mark: Mark) {
    this.marks.set(`${strike} ${kind}`, mark);
  }
  /** The listed strike nearest the price, and the one `steps` strikes above it (below, when negative). */
  atm(): number {
    return this.strikes.reduce(
      (best, one) => (Math.abs(one - this.spot) < Math.abs(best - this.spot) ? one : best),
      this.strikes[0] ?? 0,
    );
  }
  away(steps: number): number | undefined {
    return this.strikes[this.strikes.indexOf(this.atm()) + steps];
  }
  /** A contract's bid and ask, when both stand. */
  quote(strike: number, kind: Kind): { bid: number; ask: number; mid: number } | undefined {
    const mark = this.marks.get(`${strike} ${kind}`);
    if (!mark?.bid || !mark.ask || mark.ask < mark.bid) return undefined;
    return { bid: mark.bid, ask: mark.ask, mid: (mark.bid + mark.ask) / 2 };
  }
  /** The at-the-money call and put together, and their implied volatility. */
  straddle(): number | undefined {
    const [call, put] = [this.quote(this.atm(), "CE"), this.quote(this.atm(), "PE")];
    return call && put ? call.mid + put.mid : undefined;
  }
  atmIv(): number | undefined {
    const found = (["CE", "PE"] as const).flatMap(
      (kind) => this.marks.get(`${this.atm()} ${kind}`)?.iv || [],
    );
    return found.length ? found.reduce((sum, one) => sum + one, 0) / found.length : undefined;
  }
  /** Kept once a minute: what the straddle cost and the implied volatility then. */
  note(now: number) {
    const minute = minuteOfDay(now);
    const [straddle, iv] = [this.straddle(), this.atmIv()];
    if (straddle) this.straddles.set(minute, straddle);
    if (iv) this.ivs.set(minute, iv);
  }
  private back<T>(from: Map<number, T>, minutes: number, now: number): T | undefined {
    const at = minuteOfDay(now) - minutes;
    // A minute without a tick: the one before it stands.
    for (let k = 0; k < 3; k++) {
      const found = from.get(at - k);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  /** The underlying's close `minutes` ago. */
  ago(minutes: number, now: number): number | undefined {
    return this.back(this.bars, minutes, now)?.close;
  }
  straddleAgo(minutes: number, now: number): number | undefined {
    return this.back(this.straddles, minutes, now);
  }
  ivAgo(minutes: number, now: number): number | undefined {
    return this.back(this.ivs, minutes, now);
  }
  /** The high and low of the last `minutes`, when most of them are known. */
  range(minutes: number, now: number): { high: number; low: number } | undefined {
    const end = minuteOfDay(now);
    const found: Bar[] = [];
    for (let minute = end - minutes + 1; minute <= end; minute++) {
      const bar = this.bars.get(minute);
      if (bar) found.push(bar);
    }
    if (found.length < minutes * 0.8) return undefined;
    return {
      high: Math.max(...found.map((bar) => bar.high)),
      low: Math.min(...found.map((bar) => bar.low)),
    };
  }
  /** The session before this minute: its high, low, average price and how many minutes are known. */
  before(now: number): { high: number; low: number; average: number; bars: number } | undefined {
    const end = minuteOfDay(now);
    const found = [...this.bars].filter(([minute]) => minute < end).map(([, bar]) => bar);
    if (!found.length) return undefined;
    return {
      high: Math.max(...found.map((bar) => bar.high)),
      low: Math.min(...found.map((bar) => bar.low)),
      average: found.reduce((sum, bar) => sum + bar.close, 0) / found.length,
      bars: found.length,
    };
  }
}

export type LegOf = { strike: number; kind: Kind; side: 1 | -1 };
/** What a tactic asks for: its legs, its gain and loss to close at as parts of what it paid or received. */
export type Opening = {
  legs: LegOf[];
  target: number;
  stop: number;
  /** Closed after this many minutes whatever it stands at; null for held until 15:15. */
  minutes: number | null;
  why: string;
};
export type OptionTactic = {
  id: string;
  about: string;
  decide(market: OptionMarket, now: number): Opening | null;
};

const legsOf = (market: OptionMarket, plan: readonly [1 | -1, Kind, number][]): LegOf[] | null => {
  const legs: LegOf[] = [];
  for (const [side, kind, steps] of plan) {
    const strike = market.away(steps);
    if (strike === undefined) return null;
    legs.push({ strike, kind, side });
  }
  return legs;
};
const percent = (value: number) => `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}%`;

/** The tactics: each a view of the next minutes or hours, as a position whose loss has a limit. */
export const OPTION_TACTICS: readonly OptionTactic[] = [
  {
    id: "momentum-debit",
    about:
      "the underlying has moved 0.12% in 5 minutes and 0.2% in 15, the same way: a debit spread that way (at the money bought, two strikes on sold); +35% / -25% of what it cost, or 30 minutes",
    decide(market, now) {
      const [five, fifteen] = [market.ago(5, now), market.ago(15, now)];
      if (!five || !fifteen) return null;
      const [fast, slow] = [market.spot / five - 1, market.spot / fifteen - 1];
      if (Math.abs(fast) < 0.0012 || Math.abs(slow) < 0.002 || fast * slow < 0) return null;
      const up = fast > 0;
      const legs = legsOf(
        market,
        up
          ? [
              [1, "CE", 0],
              [-1, "CE", 2],
            ]
          : [
              [1, "PE", 0],
              [-1, "PE", -2],
            ],
      );
      return (
        legs && {
          legs,
          target: 0.35,
          stop: 0.25,
          minutes: 30,
          why: `${percent(fast)} in 5 minutes, ${percent(slow)} in 15`,
        }
      );
    },
  },
  {
    id: "fade-credit",
    about:
      "the underlying is 0.35% from the session's average price and has turned back: a credit spread beyond the move (two strikes out sold, four bought); 40% of the premium kept, or as much lost, or 15:15",
    decide(market, now) {
      const [session, three] = [market.before(now), market.ago(3, now)];
      if (!session || session.bars < 30 || !three) return null;
      const far = market.spot / session.average - 1;
      if (Math.abs(far) < 0.0035) return null;
      if (far > 0 ? market.spot >= three : market.spot <= three) return null;
      const legs = legsOf(
        market,
        far > 0
          ? [
              [1, "CE", 4],
              [-1, "CE", 2],
            ]
          : [
              [1, "PE", -4],
              [-1, "PE", -2],
            ],
      );
      return (
        legs && {
          legs,
          target: 0.4,
          stop: 1,
          minutes: null,
          why: `${percent(far)} from the session's average ${session.average.toFixed(2)} and turning back`,
        }
      );
    },
  },
  {
    id: "range-condor",
    about:
      "the last 30 minutes stayed within 0.25%: an iron condor three strikes out each side, wings two further; 25% of the premium kept, or 60% of it lost, or 15:15",
    decide(market, now) {
      const range = market.range(30, now);
      if (!range || (range.high - range.low) / market.spot > 0.0025) return null;
      const legs = legsOf(market, [
        [1, "PE", -5],
        [-1, "PE", -3],
        [1, "CE", 5],
        [-1, "CE", 3],
      ]);
      return (
        legs && {
          legs,
          target: 0.25,
          stop: 0.6,
          minutes: null,
          why: `the last 30 minutes stayed within ${(((range.high - range.low) / market.spot) * 100).toFixed(2)}%`,
        }
      );
    },
  },
  {
    id: "squeeze-straddle",
    about:
      "the last 20 minutes stayed within 0.12% and the at-the-money straddle is 3% cheaper than 20 minutes ago: the straddle bought for a move; +12% / -8%, or 45 minutes",
    decide(market, now) {
      const [range, was, is] = [market.range(20, now), market.straddleAgo(20, now), market.straddle()];
      if (!range || !was || !is) return null;
      if ((range.high - range.low) / market.spot > 0.0012 || is > was * 0.97) return null;
      const legs = legsOf(market, [
        [1, "CE", 0],
        [1, "PE", 0],
      ]);
      return (
        legs && {
          legs,
          target: 0.12,
          stop: 0.08,
          minutes: 45,
          why: `a quiet 20 minutes, and the straddle at ${is.toFixed(2)} against ${was.toFixed(2)} then`,
        }
      );
    },
  },
  {
    id: "breakout-long",
    about:
      "after an hour of session, the underlying passes the day's high or low by 0.03%: the at-the-money option bought that way; +25% / -15%, or 20 minutes",
    decide(market, now) {
      const session = market.before(now);
      if (!session || session.bars < 60) return null;
      const up = market.spot > session.high * 1.0003;
      if (!up && market.spot >= session.low * 0.9997) return null;
      const legs = legsOf(market, [[1, up ? "CE" : "PE", 0]]);
      return (
        legs && {
          legs,
          target: 0.25,
          stop: 0.15,
          minutes: 20,
          why: up
            ? `above the day's high ${session.high.toFixed(2)}`
            : `below the day's low ${session.low.toFixed(2)}`,
        }
      );
    },
  },
  {
    id: "iv-spike-fly",
    about:
      "implied volatility at the money rose a point in 30 minutes while the underlying stayed within 0.3%: an iron butterfly at the money, wings four strikes out; 15% of the premium kept, or 30% of it lost, or 15:15",
    decide(market, now) {
      const [range, was, is] = [market.range(30, now), market.ivAgo(30, now), market.atmIv()];
      if (!range || !was || !is) return null;
      if (is - was < 0.01 || (range.high - range.low) / market.spot > 0.003) return null;
      const legs = legsOf(market, [
        [1, "PE", -4],
        [-1, "PE", 0],
        [1, "CE", 4],
        [-1, "CE", 0],
      ]);
      return (
        legs && {
          legs,
          target: 0.15,
          stop: 0.3,
          minutes: null,
          why: `implied volatility ${(is * 100).toFixed(1)}% against ${(was * 100).toFixed(1)}% half an hour ago, the price quiet`,
        }
      );
    },
  },
];

/** The most a unit of `legs` can lose at expiry, in rupees a unit; infinite when a call sold is not covered. */
export function worstOf(legs: readonly (LegOf & { entry: number })[]): number {
  if (legs.reduce((sum, leg) => sum + (leg.kind === "CE" ? leg.side : 0), 0) < 0)
    return Number.POSITIVE_INFINITY;
  const ends = [0, ...legs.map((leg) => leg.strike), Math.max(...legs.map((leg) => leg.strike)) * 2];
  const payoff = (price: number) =>
    legs.reduce(
      (sum, leg) =>
        sum +
        leg.side * (Math.max(0, leg.kind === "CE" ? price - leg.strike : leg.strike - price) - leg.entry),
      0,
    );
  return Math.max(0, -Math.min(...ends.map(payoff)));
}

export type LivePosition = {
  tactic: string;
  legs: (LegOf & { entry: number })[];
  openedAt: number;
  /** Rupees paid, or received when `credit`. */
  basis: number;
  credit: boolean;
  /** Rupees of gain and of loss it is closed at, the most it can lose, and when its time is up. */
  target: number;
  stop: number;
  worst: number;
  until: number | null;
  charges: number;
  why: string;
};
export type LiveTrade = LivePosition & {
  closedAt: number;
  exits: number[];
  gross: number;
  net: number;
  left: string;
};

const legText = (leg: LegOf & { entry?: number }) =>
  `${leg.side > 0 ? "buy" : "sell"} ${leg.strike} ${leg.kind === "CE" ? "call" : "put"}${leg.entry === undefined ? "" : ` at ${leg.entry.toFixed(2)}`}`;
const rupees = (value: number) =>
  `${value < 0 ? "-" : "+"}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

/** The tactics' account for a day: told every tick, it opens and closes by itself. */
export class OptionLive {
  readonly market: OptionMarket;
  readonly open = new Map<string, LivePosition>();
  readonly trades: LiveTrade[] = [];
  readonly tactics: readonly OptionTactic[];
  private readonly rest = new Map<string, number>();
  private stepped = 0;
  private readonly lot: number;
  private readonly say: (line: string) => void;

  constructor(options: {
    strikes: readonly number[];
    lot: number;
    tactics?: readonly OptionTactic[];
    say?: (line: string) => void;
  }) {
    this.market = new OptionMarket(options.strikes);
    this.lot = options.lot;
    this.tactics = options.tactics ?? OPTION_TACTICS;
    this.say = options.say ?? (() => {});
  }
  spot(price: number, now: number) {
    this.market.spotTick(price, now);
    this.step(now);
  }
  option(strike: number, kind: Kind, mark: Mark, now: number) {
    this.market.optionTick(strike, kind, mark);
    this.step(now);
  }
  /** What closing `position` now would make before charges, and the price of each leg; undefined without prices. */
  private value(position: LivePosition): { gross: number; exits: number[] } | undefined {
    const exits: number[] = [];
    for (const leg of position.legs) {
      const quote = this.market.quote(leg.strike, leg.kind);
      const price = quote
        ? leg.side > 0
          ? quote.bid
          : quote.ask
        : this.market.marks.get(`${leg.strike} ${leg.kind}`)?.price;
      if (!price) return undefined;
      exits.push(price);
    }
    const gross =
      position.legs.reduce((sum, leg, i) => sum + leg.side * ((exits[i] as number) - leg.entry), 0) *
      this.lot;
    return { gross, exits };
  }
  /** Rupees every open position would make if closed now, before the charges of closing. */
  standing(): number {
    return [...this.open.values()].reduce(
      (sum, position) => sum + (this.value(position)?.gross ?? 0) - position.charges,
      0,
    );
  }
  private close(position: LivePosition, now: number, left: string): boolean {
    const valued = this.value(position);
    if (!valued) return false;
    const charges =
      position.charges +
      position.legs.reduce(
        (sum, leg, i) =>
          sum + optionCharges(leg.side > 0 ? "SELL" : "BUY", (valued.exits[i] as number) * this.lot),
        0,
      );
    const trade: LiveTrade = {
      ...position,
      charges,
      closedAt: now,
      exits: valued.exits,
      gross: valued.gross,
      net: valued.gross - charges,
      left,
    };
    this.trades.push(trade);
    this.open.delete(position.tactic);
    this.rest.set(position.tactic, now + PACE.restMs);
    this.say(`${clock(now)}  ${position.tactic}: closed (${left}): ${rupees(trade.net)} after charges`);
    return true;
  }
  private step(now: number) {
    if (now - this.stepped < 1000 || !this.market.spot) return;
    this.stepped = now;
    const minute = minuteOfDay(now);
    this.market.note(now);
    for (const position of [...this.open.values()]) {
      const valued = this.value(position);
      if (!valued) continue;
      if (minute >= HOURS.flat) this.close(position, now, "time");
      else if (valued.gross >= position.target) this.close(position, now, "target");
      else if (valued.gross <= -position.stop) this.close(position, now, "stop");
      else if (position.until !== null && now >= position.until)
        this.close(position, now, "held long enough");
    }
    if (minute < HOURS.first || minute >= HOURS.last) return;
    for (const tactic of this.tactics) {
      if (this.open.has(tactic.id) || now < (this.rest.get(tactic.id) ?? 0)) continue;
      if (this.trades.filter((trade) => trade.tactic === tactic.id).length >= PACE.most) continue;
      const opening = tactic.decide(this.market, now);
      if (opening) this.enter(tactic.id, opening, now);
    }
  }
  private enter(tactic: string, opening: Opening, now: number) {
    const legs: (LegOf & { entry: number })[] = [];
    for (const leg of opening.legs) {
      const quote = this.market.quote(leg.strike, leg.kind);
      // A wide market is not traded: the test would be of the spread, not of the tactic.
      if (!quote || quote.ask - quote.bid > Math.max(0.04 * quote.mid, 0.3)) return;
      legs.push({ ...leg, entry: leg.side > 0 ? quote.ask : quote.bid });
    }
    const paid = legs.reduce((sum, leg) => sum + leg.side * leg.entry, 0) * this.lot;
    const basis = Math.abs(paid);
    const worst = worstOf(legs) * this.lot;
    if (basis < 1 || !Number.isFinite(worst)) return;
    const position: LivePosition = {
      tactic,
      legs,
      openedAt: now,
      basis,
      credit: paid < 0,
      target: basis * opening.target,
      stop: Math.min(basis * opening.stop, worst),
      worst,
      until: opening.minutes === null ? null : now + opening.minutes * 60_000,
      charges: legs.reduce(
        (sum, leg) => sum + optionCharges(leg.side > 0 ? "BUY" : "SELL", leg.entry * this.lot),
        0,
      ),
      why: opening.why,
    };
    this.open.set(tactic, position);
    this.say(
      `${clock(now)}  ${tactic}: ${legs.map(legText).join(", ")}; ${position.credit ? "receives" : "pays"} ₹${basis.toFixed(0)}, closes at ${rupees(position.target)} or ${rupees(-position.stop)} (${opening.why})`,
    );
  }
  /** Everything still open is closed at the prices of the moment. */
  endDay(now: number) {
    for (const position of [...this.open.values()]) this.close(position, now, "time");
  }
}

/** The day by tactic, and every trade. */
export function liveText(trades: readonly LiveTrade[], tactics: readonly OptionTactic[]): string {
  const lines = ["  tactic            trades   won         net       worst"];
  for (const tactic of tactics) {
    const mine = trades.filter((trade) => trade.tactic === tactic.id);
    const net = mine.reduce((sum, trade) => sum + trade.net, 0);
    lines.push(
      `  ${tactic.id.padEnd(17)} ${String(mine.length).padStart(6)} ${(mine.length ? `${Math.round((mine.filter((trade) => trade.net > 0).length / mine.length) * 100)}%` : "-").padStart(5)} ${rupees(net).padStart(11)} ${(mine.length ? rupees(Math.min(...mine.map((trade) => trade.net))) : "-").padStart(11)}`,
    );
  }
  lines.push(
    `  all together: ${rupees(trades.reduce((sum, trade) => sum + trade.net, 0))} after charges, over ${trades.length} trade${trades.length === 1 ? "" : "s"}`,
  );
  for (const trade of trades)
    lines.push(
      `  ${clock(trade.openedAt)} to ${clock(trade.closedAt)}  ${trade.tactic}: ${trade.legs.map(legText).join(", ")} -> ${rupees(trade.net)} (${trade.left})`,
    );
  return lines.join("\n");
}
