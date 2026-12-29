// SPDX-License-Identifier: Apache-2.0
/**
 * Official statistics: today's policy rates, reference exchange rates and government bond yields from the
 * RBI's front page, and monthly history of inflation, output and interest rates from the OECD and the BIS.
 */
import type { DataProvider, MarketView, MarketViewName, SeriesMeta } from "../capabilities.js";
import { DataError } from "../errors.js";
import { type Get, getter, Kept } from "./http.js";
import { csvRows, numberOf, plain } from "./parse.js";

const HOUR = 3_600_000;
const RBI = "RBI";
const MONTHS = "January February March April May June July August September October November December".split(
  " ",
);

/** "December 22, 2026" as 2026-12-22. */
function longDay(text: string | undefined): string | null {
  const match = /([A-Z][a-z]+) (\d{1,2}), (\d{4})/.exec(text ?? "");
  const month = MONTHS.indexOf(match?.[1] ?? "") + 1;
  return match && month
    ? `${match[3]}-${String(month).padStart(2, "0")}-${match[2]?.padStart(2, "0")}`
    : null;
}

export type RbiRates = {
  policy: { name: string; percent: number }[];
  fx: { pair: string; rate: number }[];
  fxDay: string | null;
  bonds: { name: string; maturity: string; percent: number }[];
  bondDay: string | null;
};

/** The current rates the RBI's front page states. */
export function ratesOf(page: string): RbiRates {
  const all = plain(page.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " "));
  const text = all.slice(Math.max(0, all.indexOf("Policy Repo Rate")));
  const percent = (name: string) => numberOf(new RegExp(`${name}\\s*:\\s*([\\d.]+)\\s*%`).exec(text)?.[1]);
  const policy = [
    "Policy Repo Rate",
    "Standing Deposit Facility Rate",
    "Marginal Standing Facility Rate",
    "Bank Rate",
    "Fixed Reverse Repo Rate",
    "CRR",
    "SLR",
  ].flatMap((name) => {
    const value = percent(name);
    return value === null ? [] : [{ name, percent: value }];
  });
  const fx = [...text.matchAll(/INR \/ (\d+) ([A-Z]{3})\s*\*?\s*:\s*([\d.]+)/g)].map((match) => ({
    pair: `INR per ${match[1]} ${match[2]}`,
    rate: Number(match[3]),
  }));
  const bills = [...text.matchAll(/(\d+) day T-bills\s*:\s*([\d.]+)\s*%/g)].map((match) => ({
    name: `${match[1]}-day Treasury bill`,
    maturity: `${match[1]}d`,
    percent: Number(match[2]),
  }));
  const bonds = [...text.matchAll(/([\d.]+)% GS (\d{4})\s*:\s*([\d.]+)\s*%/g)].map((match) => ({
    name: `${match[1]}% Government Stock ${match[2]}`,
    maturity: match[2] as string,
    percent: Number(match[3]),
  }));
  return {
    policy,
    fx,
    fxDay: longDay(/As at [^)]*? of ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(text)?.[1]),
    bonds: [...bills, ...bonds],
    bondDay: longDay(/# as on ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(text)?.[1]),
  };
}

export function rbiProvider(options: { fetch?: typeof globalThis.fetch } = {}): DataProvider {
  const get: Get = getter(RBI, options.fetch);
  const kept = new Kept();
  const rates = () =>
    kept.get("rates", HOUR / 2, async () => {
      const read = ratesOf(await (await get("https://www.rbi.org.in/")).text());
      if (!read.policy.length)
        throw new DataError("unavailable", "RBI's page no longer states its rates where this reads them", {
          source: RBI,
        });
      return read;
    });
  const answer = (
    rows: Record<string, unknown>[],
    summary: Record<string, unknown>,
    through: string | null,
  ): MarketView => ({
    rows,
    summary,
    missing: [],
    coverage: null,
    through,
    stale: null,
    more: false,
  });
  return {
    name: RBI,
    capabilities: {
      markets: {
        view: async (view: MarketViewName) => {
          if (view === "central_banks" || view === "rate_indicators") {
            const { policy, bonds, fxDay } = await rates();
            const rows = view === "central_banks" ? policy : [...policy, ...bonds];
            return answer(
              rows.map((one) => ({ name: one.name, percent: one.percent })),
              { central_bank: "Reserve Bank of India", country: "India" },
              fxDay,
            );
          }
          if (view === "yield_curve") {
            const { bonds, bondDay } = await rates();
            return answer(
              bonds.map((one) => ({
                instrument: one.name,
                maturity: one.maturity,
                unit: { kind: "percent" },
                latest: { value: one.percent },
              })),
              {
                country: "India",
                note: "bills are cut-offs of the last auction; bonds are named by the year they mature",
              },
              bondDay,
            );
          }
          throw new DataError("unsupported", `RBI has no ${view.replaceAll("_", " ")} view`, { source: RBI });
        },
      },
    },
  };
}

// Monthly series -----------------------------------------------------------------------------------

type Series = SeriesMeta & { url: string; keep?: (row: Record<string, string>) => boolean; also: string };
const OECD = "https://sdmx.oecd.org/public/rest/data";
const BIS = "https://stats.bis.org/api/v1/data";

const series = (
  key: string,
  name: string,
  kind: "percent" | "index",
  unit: string,
  url: string,
  also: string,
  keep?: Series["keep"],
): Series => ({
  key,
  name,
  shape: "observations",
  frequency: "monthly",
  unit: { kind },
  as_published: { unit, frequency: "monthly", seasonal_adjustment: "not seasonally adjusted" },
  url,
  also,
  ...(keep ? { keep } : {}),
});

export const SERIES: readonly Series[] = [
  series(
    "in.prices.cpi_yoy",
    "India CPI inflation, year on year",
    "percent",
    "percent",
    `${OECD}/OECD.SDD.TPS,DSD_PRICES@DF_PRICES_ALL,1.0/IND.M.N.CPI.PA._T.N.GY`,
    "consumer price index retail inflation cpi",
  ),
  series(
    "in.rates.policy_repo",
    "India policy repo rate (RBI)",
    "percent",
    "percent, end of month",
    `${BIS}/WS_CBPOL/M.IN`,
    "rbi repo policy interest rate central bank",
  ),
  series(
    "in.rates.gsec_10y",
    "India 10-year government bond yield",
    "percent",
    "percent",
    `${OECD}/OECD.SDD.STES,DSD_STES@DF_FINMARK,4.0/IND.M.IRLT.PA.....`,
    "gsec long term interest rate bond yield 10 year",
  ),
  series(
    "in.output.industrial_production",
    "India industrial production index (IIP), all industry",
    "index",
    "index, 2015 = 100",
    `${OECD}/OECD.SDD.STES,DSD_STES@DF_INDSERV,4.3/IND.M.PRVM......`,
    "iip factory output growth industrial production",
    (row) => row.ACTIVITY === "BTE" && row.ADJUSTMENT === "N" && row.UNIT_MEASURE === "IX",
  ),
  series(
    "in.output.manufacturing",
    "India manufacturing production index",
    "index",
    "index, 2015 = 100",
    `${OECD}/OECD.SDD.STES,DSD_STES@DF_INDSERV,4.3/IND.M.PRVM......`,
    "iip manufacturing output",
    (row) => row.ACTIVITY === "C" && row.ADJUSTMENT === "N" && row.UNIT_MEASURE === "IX",
  ),
];

const metaOf = ({ url: _url, keep: _keep, also: _also, ...meta }: Series): SeriesMeta => meta;
const monthBefore = (month: string) => {
  const day = new Date(`${month}-01T00:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() - 1);
  return day.toISOString().slice(0, 10);
};

export function macroProvider(options: { fetch?: typeof globalThis.fetch } = {}): DataProvider {
  const NAME = "OECD and BIS";
  const get: Get = getter(NAME, options.fetch);
  const kept = new Kept();
  return {
    name: NAME,
    capabilities: {
      macroSeries: {
        search: async (query) => {
          const asked = query
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((word) => word && !["india", "indian", "rate", "the", "of", "in"].includes(word));
          const found = SERIES.map((one) => {
            const text = `${one.key} ${one.name} ${one.also}`.toLowerCase();
            return { one, hits: asked.filter((word) => text.includes(word)).length };
          }).filter(({ hits }) => hits > 0);
          // What these do not hold may be another source's: the next is asked.
          if (!found.length)
            throw new DataError("unsupported", `no Indian series matches "${query}"`, { source: NAME });
          return found.sort((a, b) => b.hits - a.hits).map(({ one }) => metaOf(one));
        },
        observations: async (key, { limit, end }, call) => {
          const one = SERIES.find((candidate) => candidate.key === key);
          if (!one) throw new DataError("unsupported", `${key} is not a series held here`, { source: NAME });
          const oecd = one.url.startsWith(OECD);
          const url = `${one.url}?startPeriod=2012-01&${oecd ? "format=csvfile" : "detail=dataonly"}`;
          const text = await kept.get(url, 6 * HOUR, async () =>
            (await get(url, oecd ? {} : { headers: { Accept: "application/vnd.sdmx.data+csv" } })).text(),
          );
          call?.signal?.throwIfAborted();
          const rows = csvRows(text)
            .filter((row) => /^\d{4}-\d{2}$/.test(row.TIME_PERIOD ?? "") && (!one.keep || one.keep(row)))
            .sort((a, b) => (a.TIME_PERIOD as string).localeCompare(b.TIME_PERIOD as string));
          const upTo = rows.filter((row) => !end || `${row.TIME_PERIOD}-01` <= end);
          const page = upTo.slice(-limit);
          return {
            series: metaOf(one),
            coverage: {
              missing: [],
              earlier_end: page.length < upTo.length ? monthBefore(page[0]?.TIME_PERIOD as string) : null,
            },
            observations: page.map((row) => {
              const month = row.TIME_PERIOD as string;
              const [year, number] = month.split("-") as [string, string];
              return {
                value: numberOf(row.OBS_VALUE),
                status: null,
                // The date each value was published is not given, so none is claimed.
                known_from: null,
                period: {
                  kind: "month",
                  start: `${month}-01`,
                  label: `${MONTHS[Number(number) - 1]} ${year}`,
                },
              };
            }),
          };
        },
      },
    },
  };
}
