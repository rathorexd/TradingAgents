// SPDX-License-Identifier: Apache-2.0
/** The swing rules for the main agent. */
import { z } from "zod";
import { DataError } from "../data/errors.js";
import { type PaperBroker, PaperRefusal } from "../paper/broker.js";
import { accountText } from "../paper/report.js";
import { defineTool, type Tool, ToolRefusalError } from "../tools/index.js";
import { ruleOf, type SwingDesk, UNIVERSES } from "./desk.js";
import { resultText, rulesText, scanText } from "./report.js";
import { RULES } from "./rules.js";
import { changeStocks, readStocks, type Stocks, stocksText } from "./stocks.js";

const refused = (error: unknown): never => {
  throw error instanceof PaperRefusal || error instanceof DataError
    ? new ToolRefusalError(error.message)
    : error;
};
/** `stocks` after one of the actions on `symbols`. */
export function changed(
  stocks: Stocks,
  action: "add_stocks" | "remove_stocks" | "block_stocks",
  symbols: readonly string[],
): void {
  const without = (list: string[]) => list.filter((one) => !symbols.includes(one));
  stocks.added = action === "add_stocks" ? [...stocks.added, ...symbols] : without(stocks.added);
  stocks.blocked = action === "block_stocks" ? [...stocks.blocked, ...symbols] : without(stocks.blocked);
}

const IDS = RULES.map((one) => one.id) as [string, ...string[]];

export function swingTools(desk: SwingDesk, broker: PaperBroker, home: string): Tool[] {
  return [
    defineTool({
      name: "swing",
      description:
        "Swing trading rules (breakout, pullback, trend) over NSE's large shares. rules: what each does. scan: which shares meet " +
        "them at the last close, with stop and size. backtest: how one rule did over past years against simply holding the " +
        "same shares; report its result as it is, also when the rule did worse. follow: place one rule's sales and purchases in " +
        "the user's paper account, only when the user asks for that. stocks shows the user's own list; add_stocks adds shares to what " +
        "the rules trade, remove_stocks takes them off that list or off the blocked ones, block_stocks keeps shares from ever " +
        "being bought: change it only as the user says. The universe mine is the user's own list alone. A scan or backtest reads many shares and can take a minute.",
      input: z.object({
        action: z.enum([
          "rules",
          "scan",
          "backtest",
          "follow",
          "stocks",
          "add_stocks",
          "remove_stocks",
          "block_stocks",
        ]),
        symbols: z
          .array(z.string().trim().min(1).max(20))
          .max(50)
          .optional()
          .describe("NSE tickers, for the stocks actions"),
        rule: z
          .enum(IDS)
          .optional()
          .describe("Needed for backtest and follow; scan covers all rules without it"),
        universe: z.enum(UNIVERSES).default("nifty100"),
        years: z.number().min(1).max(10).default(5).describe("Years to backtest"),
      }),
      kind: "control",
      parallelSafe: false,
      run: async ({ action, rule, universe, years, symbols }, { signal }) => {
        if (action === "rules") return { text: rulesText(), summary: "Swing rules" };
        try {
          if (action === "stocks")
            return { text: stocksText(await readStocks(home)), summary: "The user's list of shares" };
          if (action === "add_stocks" || action === "remove_stocks" || action === "block_stocks") {
            const given = (symbols ?? []).map((one) => one.toUpperCase().replace(/^NSE:/, ""));
            if (!given.length) throw new ToolRefusalError("Name the shares in symbols.");
            const unknown = action === "remove_stocks" ? [] : await desk.unknown(given);
            if (unknown.length) throw new ToolRefusalError(`NSE lists no ${unknown.join(", ")}.`);
            const now = await changeStocks(home, (stocks) => changed(stocks, action, given));
            return { text: stocksText(now), summary: "The user's list of shares changed" };
          }
          if (action === "scan") {
            const [scan, view] = await Promise.all([
              desk.scan(rule ? [ruleOf(rule)] : RULES, universe, signal),
              // Without a paper account the sizes are for ten lakh.
              broker.view().catch((error) => {
                if (error instanceof PaperRefusal) return undefined;
                throw error;
              }),
            ]);
            const exits = view ? await desk.exits(view, signal) : [];
            const leave = exits.map(
              (one) => `Paper position to sell (${one.rule}): ${one.symbol}, ${one.why}`,
            );
            return {
              text: [
                scanText(scan, view?.equity ?? 1_000_000, (view?.account.limits.position ?? 25) / 100),
                ...leave,
              ].join("\n"),
              summary: `${scan.signals.length} swing signals`,
            };
          }
          if (!rule) throw new ToolRefusalError("Name the rule.");
          if (action === "backtest")
            return {
              text: resultText(await desk.test(ruleOf(rule), universe, years, signal)),
              summary: `Backtest of ${rule}`,
            };
          const { done, view } = await desk.follow(broker, ruleOf(rule), universe, "agent", signal);
          return {
            text: [...done, "", accountText(view)].join("\n"),
            summary: `Paper account follows ${rule}`,
          };
        } catch (error) {
          return refused(error);
        }
      },
    }),
  ];
}
