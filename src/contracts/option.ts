// SPDX-License-Identifier: Apache-2.0
/** How an option contract is written: NIFTY-29DEC26-25500-CE, and as a key NFO:NIFTY-29DEC26-25500-CE. */
export type Contract = { underlying: string; expiry: string; strike: number; kind: "CE" | "PE" };

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const PREFIX = "NFO:";
const NAMES: Record<string, string> = {
  NIFTY50: "NIFTY",
  "NIFTY 50": "NIFTY",
  NIFTY_50: "NIFTY",
  NIFTYBANK: "BANKNIFTY",
  "NIFTY BANK": "BANKNIFTY",
  "BANK NIFTY": "BANKNIFTY",
  NIFTY_BANK: "BANKNIFTY",
};

/** The name NSE lists an underlying's options by: NIFTY, BANKNIFTY, RELIANCE. */
export function underlyingName(given: string): string {
  const name = given
    .trim()
    .toUpperCase()
    .replace(/^SERIES:IN\.EQUITY_INDEX\./, "")
    .replace(/^(XNSE|NSE|SECURITY):/, "");
  return NAMES[name] ?? name;
}

/** An expiry given as 2026-12-29, 29DEC26, 29-Dec-2026, as a date; undefined for anything else. */
export function expiryDay(given: string): string | undefined {
  if (/^\d{4}-\d{2}-\d{2}$/.test(given)) return given;
  const [, day, name, year] =
    /^(\d{1,2})[- ]?([A-Z]{3})[- ]?(?:20)?(\d{2})$/.exec(given.trim().toUpperCase()) ?? [];
  const month = MONTHS.indexOf(name ?? "") + 1;
  return day && month ? `20${year}-${String(month).padStart(2, "0")}-${day.padStart(2, "0")}` : undefined;
}
/** A date the way contracts write it: 29DEC26. */
export const shortDay = (date: string) =>
  `${date.slice(8)}${MONTHS[Number(date.slice(5, 7)) - 1]}${date.slice(2, 4)}`;

export function contractOf(given: string): Contract | undefined {
  const text = given.trim().toUpperCase().replace(/\s+/g, "-");
  const [, name, day, strike, kind] =
    /^(?:NFO:)?([A-Z0-9][A-Z0-9&-]*?)-(\d{1,2}[A-Z]{3}\d{2})-(\d+(?:\.\d+)?)-?(CE|PE)$/.exec(text) ?? [];
  const expiry = day && expiryDay(day);
  if (!name || !expiry || !strike) return undefined;
  return { underlying: underlyingName(name), expiry, strike: Number(strike), kind: kind as Contract["kind"] };
}
export const contractKey = ({ underlying, expiry, strike, kind }: Contract) =>
  `${PREFIX}${underlying}-${shortDay(expiry)}-${strike}-${kind}`;
export const isOption = (key: string) => key.startsWith(PREFIX);
