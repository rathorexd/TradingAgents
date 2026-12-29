// SPDX-License-Identifier: Apache-2.0
/** The paper account for the main agent. The limits the account trades within are the user's alone to change. */
import { z } from "zod";
import { defineTool, type Tool, ToolRefusalError } from "../tools/index.js";
import { type PaperBroker, PaperRefusal } from "./broker.js";
import { accountText, orderLine, tradesText } from "./report.js";

const refused = (error: unknown): never => {
  throw error instanceof PaperRefusal ? new ToolRefusalError(error.message) : error;
};

export function paperTools(broker: PaperBroker): Tool[] {
  return [
    defineTool({
      name: "paper_account",
      description:
        "The user's paper trading account (virtual money at real prices): its value against the NIFTY 50, holdings, open " +
        "orders and limits; or its trades. It holds no real shares: what the user says they own is theirs, not this.",
      input: z.object({ view: z.enum(["account", "trades"]).default("account") }),
      kind: "control",
      parallelSafe: false,
      run: async ({ view }) => {
        const seen = await broker.view().catch(refused);
        return {
          text: view === "trades" ? tradesText(seen) : accountText(seen),
          summary: "Paper account read",
        };
      },
    }),
    defineTool({
      name: "paper_order",
      description:
        "Place or cancel an order in the user's paper account (virtual money; it cannot reach a real broker). Only when the " +
        "user asks for a paper trade, or agrees to one you proposed: never on your own initiative. buy and sell take a " +
        "quantity; a limit price makes a limit order, without one it trades at the market (at the next open when the market is " +
        "closed). A buy can carry a stop and a target. protect sets a stop, a target or both for shares held. cancel takes the " +
        "order's id. Say why in reason: it is kept with the trade. Options: name the contract as NIFTY-29DEC26-25500-CE, with " +
        "the quantity in lots; check it with option_payoff first. An option can be sold only when its loss has a limit, so place " +
        "the leg bought before the leg sold (a spread), and close the leg sold first. Options held to expiry settle in cash.",
      input: z
        .object({
          action: z.enum(["buy", "sell", "protect", "cancel"]),
          symbol: z
            .string()
            .trim()
            .min(1)
            .max(32)
            .optional()
            .describe("An NSE ticker, BSE:TICKER, or an option as NIFTY-29DEC26-25500-CE"),
          quantity: z.number().int().positive().optional().describe("Shares; for an option, lots"),
          limit: z.number().positive().optional().describe("A limit price in rupees"),
          stop: z.number().positive().optional().describe("Sell if the price falls to this"),
          target: z.number().positive().optional().describe("Sell if the price rises to this"),
          until_cancelled: z.boolean().default(false).describe("Keep a limit order past the day"),
          order: z.string().trim().max(12).optional().describe("The id of the order to cancel"),
          reason: z.string().trim().max(300).optional(),
        })
        .strict(),
      kind: "control",
      parallelSafe: false,
      run: async ({ action, symbol, quantity, limit, stop, target, until_cancelled, order, reason }) => {
        if (action === "cancel") {
          if (!order) throw new ToolRefusalError("Name the order to cancel by its id.");
          return {
            text: accountText(await broker.cancel(order).catch(refused)),
            summary: `Paper order ${order} cancelled`,
          };
        }
        if (!symbol) throw new ToolRefusalError("Name the share.");
        if (action === "protect") {
          const view = await broker.protect(symbol, { stop, target }, "agent").catch(refused);
          return { text: accountText(view), summary: `Paper stop or target set for ${symbol}` };
        }
        if (!quantity) throw new ToolRefusalError("Say how many shares.");
        const placed = await broker
          .place({
            symbol,
            side: action === "buy" ? "BUY" : "SELL",
            quantity,
            type: limit === undefined ? "MARKET" : "LIMIT",
            price: limit,
            validity: until_cancelled ? "GTC" : undefined,
            stop,
            target,
            reason,
            by: "agent",
          })
          .catch(refused);
        return {
          text: `Placed ${orderLine(placed.order)}\n\n${accountText(placed.view)}`,
          summary: `Paper order ${orderLine(placed.order)}`,
        };
      },
    }),
  ];
}
