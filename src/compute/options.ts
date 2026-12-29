// SPDX-License-Identifier: Apache-2.0
/**
 * European options on a forward (Black 1976): what NSE's index and stock options are. The forward is read from the
 * options' own prices, so no dividend or carry has to be assumed.
 */
export type OptionKind = "CE" | "PE";
export type Greeks = { delta: number; gamma: number; theta: number; vega: number };

/** The yearly rate cash is discounted at; over weeks it barely matters. */
const RATE = 0.06;
const YEAR_MS = 365 * 86_400_000;

export const yearsBetween = (from: number, to: number) => Math.max(0, to - from) / YEAR_MS;

/** The normal distribution's cumulative probability (Abramowitz and Stegun 26.2.17, to 7 decimals). */
export function normal(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail =
    (Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI)) *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - tail : tail;
}
const density = (x: number) => Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);

export const intrinsic = (kind: OptionKind, strike: number, at: number) =>
  Math.max(0, kind === "CE" ? at - strike : strike - at);

export function priceOf(
  kind: OptionKind,
  forward: number,
  strike: number,
  years: number,
  volatility: number,
): number {
  const discount = Math.exp(-RATE * years);
  const spread = volatility * Math.sqrt(years);
  if (!(spread > 0)) return discount * intrinsic(kind, strike, forward);
  const d1 = Math.log(forward / strike) / spread + spread / 2;
  const d2 = d1 - spread;
  return kind === "CE"
    ? discount * (forward * normal(d1) - strike * normal(d2))
    : discount * (strike * normal(-d2) - forward * normal(-d1));
}

/** The volatility (a fraction a year) that gives `price`; null when none does. */
export function impliedVolatility(
  kind: OptionKind,
  price: number,
  forward: number,
  strike: number,
  years: number,
): number | null {
  let low = 0.005;
  let high = 4;
  if (
    !(years > 0) ||
    !(price > priceOf(kind, forward, strike, years, low)) ||
    price >= priceOf(kind, forward, strike, years, high)
  )
    return null;
  for (let i = 0; i < 60; i++) {
    const middle = (low + high) / 2;
    if (priceOf(kind, forward, strike, years, middle) < price) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

/** Per unit: delta, gamma, theta over one calendar day, and vega for one point of volatility. */
export function greeksOf(
  kind: OptionKind,
  forward: number,
  strike: number,
  years: number,
  volatility: number,
): Greeks {
  const discount = Math.exp(-RATE * years);
  const spread = volatility * Math.sqrt(years);
  const d1 = Math.log(forward / strike) / spread + spread / 2;
  const day = 1 / 365;
  const now = priceOf(kind, forward, strike, years, volatility);
  return {
    delta: discount * (kind === "CE" ? normal(d1) : normal(d1) - 1),
    gamma: (discount * density(d1)) / (forward * spread),
    // To expiry when less than a day is left.
    theta: priceOf(kind, forward, strike, Math.max(0, years - day), volatility) - now,
    vega: (discount * forward * density(d1) * Math.sqrt(years)) / 100,
  };
}

/** The forward that call and put prices at one strike agree on. */
export const forwardOf = (strike: number, call: number, put: number, years: number) =>
  strike + (call - put) * Math.exp(RATE * years);

/** An option held (a positive quantity) or written (a negative one). */
export type Leg = { kind: OptionKind; strike: number; quantity: number };

const worthAt = (legs: readonly Leg[], at: number) =>
  legs.reduce((sum, leg) => sum + leg.quantity * intrinsic(leg.kind, leg.strike, at), 0);
/** What each point above the highest strike adds. */
const slopeAbove = (legs: readonly Leg[]) =>
  legs.reduce((sum, leg) => sum + (leg.kind === "CE" ? leg.quantity : 0), 0);

/** The least and the most `legs` can be worth at expiry; infinite where nothing bounds them. */
export function boundsOf(legs: readonly Leg[]): { least: number; most: number } {
  const corners = [0, ...legs.map((leg) => leg.strike)].map((at) => worthAt(legs, at));
  const slope = slopeAbove(legs);
  return {
    least: slope < 0 ? Number.NEGATIVE_INFINITY : Math.min(...corners),
    most: slope > 0 ? Number.POSITIVE_INFINITY : Math.max(...corners),
  };
}

/** The prices at expiry where `legs`, bought for `cost` (negative when paid for them), neither gain nor lose. */
export function breakevensOf(legs: readonly Leg[], cost: number): number[] {
  const strikes = [...new Set(legs.map((leg) => leg.strike))].sort((a, b) => a - b);
  const highest = strikes.at(-1) ?? 0;
  const gain = (at: number) => worthAt(legs, at) - cost;
  const points = [0, ...strikes, highest * 3];
  const found: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1] as number, points[i] as number];
    const [from, to] = [gain(a), gain(b)];
    if (from * to < 0) found.push(a + ((b - a) * from) / (from - to));
    else if (to === 0 && from !== 0) found.push(b);
  }
  return found;
}

/** The chance the prices' volatility gives that `legs` end worth more than `cost`, without any drift. */
export function chanceOfGain(
  legs: readonly Leg[],
  cost: number,
  forward: number,
  years: number,
  volatility: number,
): number {
  const spread = volatility * Math.sqrt(years);
  if (!(spread > 0)) return worthAt(legs, forward) > cost ? 1 : 0;
  const below = (at: number) => (at <= 0 ? 0 : normal(Math.log(at / forward) / spread + spread / 2));
  const edges = [0, ...breakevensOf(legs, cost)];
  return edges.reduce((sum, from, i) => {
    const to = edges[i + 1];
    const middle = to === undefined ? from * 1.5 + 1 : (from + to) / 2;
    return worthAt(legs, middle) > cost ? sum + (to === undefined ? 1 : below(to)) - below(from) : sum;
  }, 0);
}
