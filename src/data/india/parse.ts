// SPDX-License-Identifier: Apache-2.0
/** Reading what Indian sources write: their dates, numbers, CSV, RSS and XBRL. Pure functions. */

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

/** "22-Dec-2026" (or 30-SEP-2026) as 2026-12-22. */
export function dayOfNse(text: string | null | undefined): string | null {
  const match = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(text?.trim() ?? "");
  const month = MONTHS.indexOf(match?.[2]?.toUpperCase() ?? "") + 1;
  if (!match || !month) return null;
  return `${match[3]}-${String(month).padStart(2, "0")}-${(match[1] as string).padStart(2, "0")}`;
}

/** "22-Dec-2026 21:35:01", India time, as a UTC instant. */
export function instantOfNse(text: string | null | undefined): string | null {
  const day = dayOfNse(text);
  const time = /\s(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(text ?? "");
  if (!day || !time) return null;
  return instantInIndia(`${day}T${(time[1] as string).padStart(2, "0")}:${time[2]}:${time[3] ?? "00"}`);
}

/** A local India time (2026-12-22T21:35:01) as a UTC instant. */
export function instantInIndia(local: string): string | null {
  const ms = Date.parse(`${local}+05:30`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** 2026-12-22 as NSE's queries write it: 22-12-2026. */
export function nseQueryDay(date: string): string {
  return date.slice(0, 10).split("-").reverse().join("-");
}

/** A number as sources write it ("1,614.67", " 42 "), or null for a dash, a blank or words. */
export function numberOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const text = value.replaceAll(",", "").trim();
  return /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(text) ? Number(text) : null;
}

/** The rows of a CSV with a header line; quoted fields may hold commas. */
export function csvRows(text: string): Record<string, string>[] {
  const cells = (line: string) =>
    [...line.matchAll(/("(?:[^"]|"")*"|[^,]*)(?:,|$)/g)].map((match) =>
      (match[1] as string).trim().replace(/^"|"$/g, "").replaceAll('""', '"').trim(),
    );
  const [head, ...lines] = text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim());
  const names = cells(head ?? "");
  return lines.map((line) => {
    const values = cells(line);
    return Object.fromEntries(names.flatMap((name, i) => (name ? [[name, values[i] ?? ""]] : [])));
  });
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", amp: "&" };

/** Text with its entities read, once each. */
function unescaped(text: string): string {
  return text.replace(/&(?:#(x?)([0-9a-f]+)|(lt|gt|quot|apos|nbsp|amp));/gi, (whole, hex, digits, name) => {
    if (name) return ENTITIES[name.toLowerCase()] ?? whole;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Text with its markup removed and its entities read; feeds escape their markup, so it is removed after. */
export function plain(html: string): string {
  return unescaped(html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"))
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type FeedItem = {
  title: string;
  link: string | null;
  published: string | null;
  source: string | null;
  summary: string;
};

/** An RSS feed's items; a time without a zone is India time. */
export function feedItems(xml: string): FeedItem[] {
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/g)].map((match) => {
    const body = match[1] as string;
    const field = (name: string) => {
      const found = new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`).exec(body)?.[1];
      return found === undefined ? null : plain(found);
    };
    const time = field("pubDate");
    const zoned = time && !/(GMT|UTC|Z|[+-]\d{2}:?\d{2})$/.test(time) ? `${time} +0530` : time;
    const ms = zoned ? Date.parse(zoned) : Number.NaN;
    return {
      title: field("title") ?? "",
      link: field("link") || null,
      published: Number.isNaN(ms) ? null : new Date(ms).toISOString(),
      source: field("source"),
      summary: field("description") ?? "",
    };
  });
}

type XbrlContext = { start: string | null; end: string; dimensional: boolean };
type XbrlFact = { tag: string; context: string; unit: string | null; value: string };

/** An XBRL instance's contexts and facts, in the order the document states them. */
export function xbrl(xml: string): { contexts: Map<string, XbrlContext>; facts: XbrlFact[] } {
  const contexts = new Map<string, XbrlContext>();
  const blocks = /<(?:xbrli:)?context id="([^"]+)"[^>]*>([\s\S]*?)<\/(?:xbrli:)?context>/g;
  for (const [, id, body] of xml.matchAll(blocks)) {
    const date = (name: string) =>
      new RegExp(`<(?:xbrli:)?${name}>\\s*(\\d{4}-\\d{2}-\\d{2})`).exec(body as string)?.[1] ?? null;
    const end = date("instant") ?? date("endDate");
    if (end)
      contexts.set(id as string, {
        start: date("startDate"),
        end,
        dimensional: /explicitMember|typedMember/.test(body as string),
      });
  }
  const facts: XbrlFact[] = [];
  const elements = /<([\w-]+):(\w+)((?:\s+[\w:-]+="[^"]*")+)\s*>([^<]*)<\/\1:\2>/g;
  for (const [, , tag, attributes, value] of xml.matchAll(elements)) {
    const attribute = (name: string) =>
      new RegExp(`\\b${name}="([^"]*)"`).exec(attributes as string)?.[1] ?? null;
    const context = attribute("contextRef");
    if (context)
      facts.push({
        tag: tag as string,
        context,
        unit: attribute("unitRef"),
        value: (value as string).trim(),
      });
  }
  return { contexts, facts };
}

/** "RevenueFromOperations" as people read it: "Revenue From Operations". */
export function words(tag: string): string {
  return tag
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .trim();
}

export type InsiderTrade = {
  person: string;
  category: string | null;
  side: string | null;
  mode: string | null;
  security: string | null;
  shares: number | null;
  value: number | null;
  before: number | null;
  after: number | null;
  date: string | null;
};

/** The trades one insider trading disclosure (SEBI PIT, the form of 2026) reports, one to a context. */
export function insiderTradesOf(xml: string): InsiderTrade[] {
  const people = new Map<string, Map<string, string>>();
  for (const { tag, context, value } of xbrl(xml).facts) {
    const fields = people.get(context) ?? new Map<string, string>();
    fields.set(tag, plain(value));
    people.set(context, fields);
  }
  return [...people.values()].flatMap((fields) => {
    const person = fields.get("NameOfThePerson");
    if (!person) return [];
    const given = (tag: string) => fields.get(tag) || null;
    return [
      {
        person,
        category: given("CategoryOfPerson"),
        side: given("SecuritiesAcquiredOrDisposedTransactionType"),
        mode: given("ModeOfAcquisitionOrDisposal"),
        security: given("TypeOfInstrument"),
        shares: numberOf(given("SecuritiesAcquiredOrDisposedNumberOfSecurity")),
        value: numberOf(given("SecuritiesAcquiredOrDisposedValueOfSecurity")),
        before: numberOf(given("SecuritiesHeldPriorToAcquisitionOrDisposalNumberOfSecurity")),
        after: numberOf(given("SecuritiesHeldPostAcquistionOrDisposalNumberOfSecurity")),
        date: given("DateOfAllotmentAdviceOrAcquisitionOfSharesOrSaleOfSharesSpecifyToDate"),
      },
    ];
  });
}

export type StatementName = "income_statement" | "balance_sheet" | "cash_flow";
type ReadLine = { line: string; value: number; unit: string };
export type ReadStatement = { start: string | null; end: string; lines: ReadLine[]; zeros: number };

/**
 * Segment and tax detail that sits among a results filing's lines but is not part of the statement; and
 * three ratios whose filed values are about a hundredth of what the companies publish.
 */
const ASIDE =
  /^(DebtEquityRatio|DebtServiceCoverageRatio|InterestServiceCoverageRatio|Segment|InterSegment|OtherUnallocable|UnAllocable|NetSegment|AmountOfItem|IncomeTaxRelatingToItems)/;
const CASH_FLOW_START = /^(AdjustmentsFor|ProfitBeforeExtraordinaryItemsAndTax$)/;
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;

/**
 * One statement of a results filing (SEBI's integrated filing or the older result format), or null when the
 * filing does not have it. Quarterly income is the quarter alone; cash flow is only filed from the year's
 * start, so its span says how long it covers. Lines filed as zero are counted, not listed.
 */
export function statementOf(
  xml: string,
  statement: StatementName,
  period: "quarterly" | "annual",
): ReadStatement | null {
  const { contexts, facts } = xbrl(xml);
  const whole = [...contexts].filter(([, context]) => !context.dimensional);
  // The period reported: the latest end of any whole-company duration.
  const end = whole
    .flatMap(([, context]) => (context.start ? [context.end] : []))
    .sort()
    .at(-1);
  if (!end) return null;
  const length = (id: string) => days(contexts.get(id)?.start ?? end, end);
  const durations = whole.filter(([, context]) => context.start && context.end === end).map(([id]) => id);
  const year = durations.filter((id) => length(id) > 350 && length(id) < 380);
  let wanted: string[];
  if (statement === "balance_sheet") {
    // A balance sheet at a year's end is known by the year reported with it.
    wanted =
      period === "annual" && !year.length
        ? []
        : whole.filter(([, context]) => !context.start && context.end === end).map(([id]) => id);
  } else if (period === "annual") wanted = year;
  else if (statement === "cash_flow") wanted = durations.sort((a, b) => length(b) - length(a));
  else wanted = durations.filter((id) => length(id) > 80 && length(id) < 100);
  for (const context of wanted) {
    const seen = new Set<string>();
    const own = facts.filter((fact) => {
      if (fact.context !== context || !fact.unit || ASIDE.test(fact.tag) || seen.has(fact.tag)) return false;
      seen.add(fact.tag);
      return numberOf(fact.value) !== null;
    });
    const first = own.findIndex((fact) => CASH_FLOW_START.test(fact.tag));
    let chosen = own;
    if (statement === "cash_flow") chosen = first < 0 ? [] : own.slice(first);
    else if (statement === "income_statement" && first >= 0) chosen = own.slice(0, first);
    const lines = chosen
      .filter((fact) => fact.tag !== "CashAndCashEquivalentsCashFlowStatement")
      .map((fact) => ({
        line: words(fact.tag),
        value: Number(fact.value),
        unit: fact.unit === "INRPerShare" ? "INR/share" : fact.unit === "pure" ? "ratio" : (fact.unit ?? ""),
      }));
    const filed = lines.filter((line) => line.value !== 0);
    if (filed.length)
      return {
        start: contexts.get(context)?.start ?? null,
        end,
        lines: filed,
        zeros: lines.length - filed.length,
      };
  }
  return null;
}

export type Holding = {
  holder: string;
  kind: "category" | "named";
  shares: number | null;
  percent: number;
};

/** A shareholding pattern's categories, and the holders it names with at least `least` percent. */
export function shareholdingOf(xml: string, least = 1): Holding[] {
  const { facts } = xbrl(xml);
  const names = new Map<string, string>();
  const shares = new Map<string, number>();
  for (const { tag, context, value } of facts) {
    if (tag === "NameOfTheShareholder") names.set(context.replace(/^D_/, ""), plain(value));
    if (tag === "NumberOfShares") shares.set(context, Number(value));
  }
  return facts.flatMap(({ tag, context, value }): Holding[] => {
    const fraction = numberOf(value);
    if (tag !== "ShareholdingAsAPercentageOfTotalNumberOfShares" || !fraction) return [];
    const percent = Number((fraction * 100).toFixed(4));
    const held = { shares: shares.get(context) ?? null, percent };
    const category = /^(.+)_ContextI$/.exec(context)?.[1];
    if (category === "ShareholdingPattern") return [];
    if (category) return [{ holder: words(category), kind: "category", ...held }];
    const holder = names.get(context);
    return holder && percent >= least ? [{ holder, kind: "named", ...held }] : [];
  });
}

type ReadAction = { type: string; value: number | null; unit: string | null };

/** What a corporate action's subject says ("Bonus 1:1", "Dividend - Rs 6 Per Share"): each action in it. */
export function actionsOf(subject: string): ReadAction[] {
  const text = subject.replace(/\s+/g, " ").trim();
  const found: ReadAction[] = [];
  const bonus = /\bbonus\b[^\d]*(\d+)\s*:\s*(\d+)/i.exec(text);
  // Bonus a:b gives a new shares for every b held.
  if (bonus)
    found.push({
      type: "split",
      value: (Number(bonus[1]) + Number(bonus[2])) / Number(bonus[2]),
      unit: "ratio",
    });
  const split =
    /(?:split|sub-?division).*?\b(?:rs|re)\b\.?\s*([\d.]+).*?\bto\b.*?\b(?:rs|re)\b\.?\s*([\d.]+)/i.exec(
      text,
    );
  if (split && Number(split[2]) > 0)
    found.push({ type: "split", value: Number(split[1]) / Number(split[2]), unit: "ratio" });
  if (/dividend/i.test(text)) {
    const amounts = [
      ...text.matchAll(/\b(?:rs|re)\b\.?\s*(\d+(?:\.\d+)?|\.\d+)(?:\s*\/-)?\s*per\s*(?:share|sh|unit)/gi),
    ];
    const total = amounts.reduce((sum, match) => sum + Number(match[1]), 0);
    found.push({
      type: "dividend",
      value: amounts.length && !split ? Number(total.toFixed(4)) : null,
      unit: "INR per share",
    });
  }
  if (!found.length && /^(annual|extra-?\s*ordinary) general meeting$/i.test(text)) return [];
  return found.length ? found : [{ type: text.toLowerCase(), value: null, unit: null }];
}
