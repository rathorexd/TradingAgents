// SPDX-License-Identifier: Apache-2.0
/** Indian listings and the indices, currencies and commodities that go with them, as each source spells them. */
import type { Instrument } from "../capabilities.js";
import { DataError } from "../errors.js";
import { parseInstrument } from "../instrument-key.js";

export type Listing = { venue: "XNSE" | "XBOM"; symbol: string };

/** The Indian listing a key names, or an `unsupported` error in `source`'s name. */
export function listingOf(
  key: string,
  source: string,
  venues: readonly Listing["venue"][] = ["XNSE"],
): Listing {
  const { kind, id } = parseInstrument(key);
  const [venue, symbol] = id.split(":", 2) as [string, string | undefined];
  if (kind !== "security" || !symbol || !venues.includes(venue as Listing["venue"])) {
    throw new DataError("unsupported", `${source} does not serve ${key} here`, { source });
  }
  return { venue: venue as Listing["venue"], symbol };
}

export function instrumentOf({ venue, symbol }: Listing, name: string | null): Instrument {
  return { key: `${venue}:${symbol}`, name: name ?? symbol, currency: "INR", venue };
}

/** Something quoted that is not a listed share: its key, name, kind and spelling at each source. */
export type Reference = { key: string; name: string; type: string; yahoo: string; kite?: string };

const index = (id: string, name: string, yahoo: string, kite?: string): Reference => ({
  key: `series:in.equity_index.${id}`,
  name,
  type: "index",
  yahoo,
  ...(kite ? { kite } : {}),
});
const world = (id: string, name: string, yahoo: string): Reference => ({
  key: `series:global.equity_index.${id}`,
  name,
  type: "index",
  yahoo,
});

export const REFERENCES: readonly Reference[] = [
  index("nifty_50", "NIFTY 50", "^NSEI", "NSE:NIFTY 50"),
  index("sensex", "S&P BSE SENSEX", "^BSESN", "BSE:SENSEX"),
  index("nifty_bank", "NIFTY Bank", "^NSEBANK", "NSE:NIFTY BANK"),
  index("nifty_500", "NIFTY 500", "^CRSLDX", "NSE:NIFTY 500"),
  index("nifty_midcap_50", "NIFTY Midcap 50", "^NSEMDCP50", "NSE:NIFTY MIDCAP 50"),
  index("nifty_it", "NIFTY IT", "^CNXIT", "NSE:NIFTY IT"),
  index("nifty_auto", "NIFTY Auto", "^CNXAUTO", "NSE:NIFTY AUTO"),
  index("nifty_pharma", "NIFTY Pharma", "^CNXPHARMA", "NSE:NIFTY PHARMA"),
  index("nifty_fmcg", "NIFTY FMCG", "^CNXFMCG", "NSE:NIFTY FMCG"),
  index("nifty_metal", "NIFTY Metal", "^CNXMETAL", "NSE:NIFTY METAL"),
  index("nifty_realty", "NIFTY Realty", "^CNXREALTY", "NSE:NIFTY REALTY"),
  index("nifty_energy", "NIFTY Energy", "^CNXENERGY", "NSE:NIFTY ENERGY"),
  index("nifty_psu_bank", "NIFTY PSU Bank", "^CNXPSUBANK", "NSE:NIFTY PSU BANK"),
  index("nifty_media", "NIFTY Media", "^CNXMEDIA", "NSE:NIFTY MEDIA"),
  index("nifty_infra", "NIFTY Infrastructure", "^CNXINFRA", "NSE:NIFTY INFRA"),
  {
    key: "series:in.volatility.india_vix",
    name: "India VIX",
    type: "volatility index",
    yahoo: "^INDIAVIX",
    kite: "NSE:INDIA VIX",
  },
  world("sp500", "S&P 500", "^GSPC"),
  world("nasdaq", "Nasdaq Composite", "^IXIC"),
  world("dow_jones", "Dow Jones Industrial Average", "^DJI"),
  world("nikkei_225", "Nikkei 225 (Japan)", "^N225"),
  world("hang_seng", "Hang Seng (Hong Kong)", "^HSI"),
  world("shanghai", "SSE Composite (Shanghai)", "000001.SS"),
  world("ftse_100", "FTSE 100 (UK)", "^FTSE"),
  world("dax", "DAX (Germany)", "^GDAXI"),
  {
    key: "series:global.volatility.vix",
    name: "CBOE VIX (US volatility)",
    type: "volatility index",
    yahoo: "^VIX",
  },
  { key: "series:global.fx.dollar_index", name: "US Dollar Index", type: "index", yahoo: "DX-Y.NYB" },
  { key: "series:global.rates.us_10y", name: "US 10-year Treasury yield", type: "rate", yahoo: "^TNX" },
  { key: "fx:USDINR", name: "US dollar in Indian rupees", type: "fx", yahoo: "USDINR=X" },
  { key: "fx:EURINR", name: "Euro in Indian rupees", type: "fx", yahoo: "EURINR=X" },
  { key: "fx:GBPINR", name: "Pound sterling in Indian rupees", type: "fx", yahoo: "GBPINR=X" },
  { key: "fx:JPYINR", name: "Japanese yen in Indian rupees", type: "fx", yahoo: "JPYINR=X" },
  { key: "future:IFEU:BRN", name: "Brent crude oil futures (USD)", type: "future", yahoo: "BZ=F" },
  { key: "future:XNYM:CL", name: "WTI crude oil futures (USD)", type: "future", yahoo: "CL=F" },
  { key: "future:XNYM:NG", name: "Natural gas futures (USD)", type: "future", yahoo: "NG=F" },
  { key: "future:XCEC:GC", name: "Gold futures (USD)", type: "future", yahoo: "GC=F" },
  { key: "future:XCEC:SI", name: "Silver futures (USD)", type: "future", yahoo: "SI=F" },
  { key: "future:XCEC:HG", name: "Copper futures (USD)", type: "future", yahoo: "HG=F" },
];

export function referenceFor(key: string): Reference | undefined {
  const { kind, id } = parseInstrument(key);
  const found = REFERENCES.find((one) => one.key.toLowerCase() === `${kind}:${id}`.toLowerCase());
  if (found) return found;
  // Any currency pair is spelled the same way.
  return kind === "fx" ? { key: `fx:${id}`, name: id, type: "fx", yahoo: `${id}=X` } : undefined;
}
