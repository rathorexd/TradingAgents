// SPDX-License-Identifier: Apache-2.0
/** What Zerodha charges for equity delivery and options, as its charges page stated on 23 December 2026. */
export type Side = "BUY" | "SELL";
export type Charges = {
  stt: number;
  exchange: number;
  sebi: number;
  stamp: number;
  gst: number;
  dp: number;
  total: number;
};

const RATES = {
  stt: 0.001,
  exchange: { XNSE: 0.0000307, XBOM: 0.0000375 },
  sebi: 0.000001,
  stamp: 0.00015,
  gst: 0.18,
  /** For each security sold on a day, whatever the quantity; GST is in it. */
  dp: 15.34,
} as const;
const OPTION_RATES = {
  brokerage: 20,
  stt: 0.0015,
  exercise: 0.0015,
  exchange: 0.0003553,
  stamp: 0.00003,
} as const;
const paise = (value: number) => Math.round(value * 100) / 100;

/** The charges on one delivery trade; brokerage is nil. `dp` is whether this sale bears the depository's fee. */
export function deliveryCharges(side: Side, value: number, venue: "XNSE" | "XBOM", dp: boolean): Charges {
  // The two taxes are charged in whole rupees.
  const stt = Math.round(value * RATES.stt);
  const stamp = side === "BUY" ? Math.round(value * RATES.stamp) : 0;
  const exchange = paise(value * RATES.exchange[venue]);
  const sebi = paise(value * RATES.sebi);
  const gst = paise((exchange + sebi) * RATES.gst);
  const fee = side === "SELL" && dp ? RATES.dp : 0;
  return {
    stt,
    exchange,
    sebi,
    stamp,
    gst,
    dp: fee,
    total: paise(stt + exchange + sebi + stamp + gst + fee),
  };
}

/** The charges on one executed option order of `value` rupees of premium: ₹20 brokerage and the taxes. */
export function optionCharges(side: Side, value: number): number {
  const exchange = paise(value * OPTION_RATES.exchange);
  const sebi = paise(value * RATES.sebi);
  const stt = side === "SELL" ? Math.round(value * OPTION_RATES.stt) : 0;
  const stamp = side === "BUY" ? Math.round(value * OPTION_RATES.stamp) : 0;
  const gst = (OPTION_RATES.brokerage + exchange + sebi) * RATES.gst;
  return paise(OPTION_RATES.brokerage + exchange + sebi + stt + stamp + gst);
}

/** The tax on an option held to expiry that ends worth `value` rupees; its writer pays none. */
export const exerciseTax = (value: number) => Math.round(value * OPTION_RATES.exercise);
