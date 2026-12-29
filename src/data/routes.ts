// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The one place that says which providers serve each capability, in order, for the home market: India's
 * own sources, or in the US setup Tauric first, then Yahoo where Yahoo serves it (quotes and daily price
 * history). Prediction-market odds come from Polymarket.
 * A provider that is not configured, or does not implement the method asked, is skipped.
 */
import { MARKET } from "../contracts/market.js";
import type { Capability } from "./capabilities.js";

export type ProviderName =
  | "tauric"
  | "yahoo"
  | "polymarket"
  | "kite"
  | "nse"
  | "yahooIndia"
  | "indiaNews"
  | "rbi"
  | "indiaMacro";

type Routes = { readonly [Name in Capability]: readonly ProviderName[] };

/**
 * India: each capability's Indian sources first, then the original ones for what is not Indian (an XNAS
 * listing, a US series). Market views are Indian sources only, so a view India lacks is said to be missing
 * rather than answered with America's.
 */
const INDIA: Routes = {
  quotes: ["nse", "kite", "yahooIndia", "tauric", "yahoo"],
  priceHistory: ["yahooIndia", "kite", "tauric", "yahoo"],
  statements: ["nse", "tauric"],
  filings: ["nse", "tauric"],
  news: ["indiaNews", "tauric"],
  profiles: ["yahooIndia", "tauric"],
  ownership: ["nse", "tauric"],
  corporateActions: ["nse", "tauric"],
  technicals: ["yahooIndia", "tauric"],
  macroSeries: ["indiaMacro", "tauric"],
  instruments: ["nse"],
  syntheses: ["tauric"],
  crossSections: ["yahooIndia"],
  markets: ["nse", "rbi", "yahooIndia"],
  predictionMarkets: ["polymarket"],
  options: ["nse"],
};

const US: Routes = {
  quotes: ["tauric", "yahoo"],
  priceHistory: ["tauric", "yahoo"],
  statements: ["tauric"],
  filings: ["tauric"],
  news: ["tauric"],
  profiles: ["tauric"],
  ownership: ["tauric"],
  corporateActions: ["tauric"],
  technicals: ["tauric"],
  macroSeries: ["tauric"],
  instruments: ["tauric"],
  syntheses: ["tauric"],
  crossSections: ["tauric"],
  markets: ["tauric"],
  predictionMarkets: ["polymarket"],
  options: [],
};

export const ROUTES: Routes = MARKET === "us" ? US : INDIA;
