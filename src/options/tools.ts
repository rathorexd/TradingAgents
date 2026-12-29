// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** Option strategies for the main agent. */
import { z } from "zod";
import { expiryDay } from "../contracts/option.js";
import { DataError } from "../data/errors.js";
import { type PaperBroker, PaperRefusal } from "../paper/broker.js";
import { accountText } from "../paper/report.js";
import { defineTool, type Tool, ToolRefusalError } from "../tools/index.js";
import { type OptionDesk, strategyOf } from "./desk.js";
import { pastText, planText, strategiesText } from "./report.js";
import { STRATEGIES } from "./strategies.js";

const IDS = STRATEGIES.map((one) => one.id) as [string, ...string[]];

export function optionStrategyTools(desk: OptionDesk, broker: PaperBroker): Tool[] {
  return [
    defineTool({
      name: "option_strategy",
      description:
        "Ready-made option strategies whose loss has a limit (spreads, iron condor, straddle, single options). strategies: what " +
        "each is for. plan: one on NSE's prices now: its legs, cost, most it can lose and make, breakevens. test: what it made " +
        "over past expiries, opened some days before each and held to the end; report the result as it is. trade: place the " +
        "plan in the user's paper account; close: close all options of one underlying there. trade and close only when the " +
        "user asks. For legs of your own choosing use option_payoff and paper_order.",
      input: z.object({
        action: z.enum(["strategies", "plan", "test", "trade", "close"]),
        symbol: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .optional()
          .describe("NIFTY, BANKNIFTY or an NSE ticker with options"),
        strategy: z.enum(IDS).optional(),
        expiry: z
          .string()
          .trim()
          .max(12)
          .optional()
          .describe("Such as 2026-12-29; else the first expiry three or more days away"),
        lots: z.number().int().min(1).max(50).default(1),
        months: z.number().min(1).max(36).default(12).describe("For test: how far back"),
        days: z.number().int().min(1).max(45).default(7).describe("For test: days before expiry to open"),
      }),
      kind: "control",
      parallelSafe: false,
      run: async ({ action, symbol, strategy, expiry, lots, months, days }, { signal }) => {
        if (action === "strategies") return { text: strategiesText(), summary: "Option strategies" };
        if (!symbol) throw new ToolRefusalError("Name the underlying in symbol.");
        try {
          if (action === "close") {
            const { done, view } = await desk.close(broker, symbol, "agent");
            return {
              text: [...done, "", accountText(view)].join("\n"),
              summary: `Paper options on ${symbol} closed`,
            };
          }
          if (!strategy) throw new ToolRefusalError("Name the strategy.");
          const chosen = strategyOf(strategy);
          if (action === "test")
            return {
              text: pastText(await desk.test(chosen, symbol, months, days, signal)),
              summary: `Test of ${strategy}`,
            };
          const day = expiry ? expiryDay(expiry) : undefined;
          if (expiry && !day) throw new ToolRefusalError("Give the expiry as a date such as 2026-12-29.");
          const plan = await desk.plan(chosen, symbol, { expiry: day, lots }, signal);
          if (action === "plan") return { text: planText(plan), summary: `${chosen.name} on ${symbol}` };
          const { done, view } = await desk.trade(broker, plan, "agent");
          return {
            text: [planText(plan), "", ...done, "", accountText(view)].join("\n"),
            summary: `Paper ${chosen.name} on ${symbol}`,
          };
        } catch (error) {
          if (error instanceof PaperRefusal || error instanceof DataError)
            throw new ToolRefusalError(error.message);
          throw error;
        }
      },
    }),
  ];
}
