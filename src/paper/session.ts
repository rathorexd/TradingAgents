// SPDX-License-Identifier: Apache-2.0
/** NSE's regular sessions: 09:15 to 15:30 in India (UTC+5:30), on weekdays that are not holidays. */
const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;

export type SessionDay = { date: string; opens: number; closes: number };

export const indianDay = (instant: number) => new Date(instant + IST_MS).toISOString().slice(0, 10);
export const opensOn = (date: string) => Date.parse(`${date}T03:45:00Z`);
export const closesOn = (date: string) => Date.parse(`${date}T10:00:00Z`);

/** The session under way at `now`, or the next one. */
export function sessionFrom(now: number, holidays: ReadonlySet<string>): SessionDay & { open: boolean } {
  for (let day = now; ; day += DAY_MS) {
    const date = indianDay(day);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6 || holidays.has(date) || closesOn(date) <= now) continue;
    return { date, opens: opensOn(date), closes: closesOn(date), open: opensOn(date) <= now };
  }
}
