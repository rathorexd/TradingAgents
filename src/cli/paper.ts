// SPDX-License-Identifier: Apache-2.0
/** `paper`: the paper trading account from the command line. */

import type { Paths } from "../config/index.js";
import { APP_NAME, errorText } from "../contracts/index.js";
import { MARKET } from "../contracts/market.js";
import type { Limits } from "../paper/book.js";
import { PaperBroker, PaperRefusal } from "../paper/broker.js";
import { indianMarket } from "../paper/market.js";
import { accountText, orderLine, tradesText } from "../paper/report.js";
import { EXIT_USAGE } from "./args.js";
import { print, toErr } from "./output.js";

const HELP = `Paper trading: virtual money at real NSE and BSE prices. No order here reaches a real broker.

  ${APP_NAME} paper                              the account, brought up to date
  ${APP_NAME} paper start 1000000                open an account with ₹10 lakh
  ${APP_NAME} paper buy RELIANCE 10              at the market (the next open, when it is closed)
  ${APP_NAME} paper buy RELIANCE 10 limit=1220 stop=1150 target=1400
  ${APP_NAME} paper sell RELIANCE 5 [limit=1300]
  ${APP_NAME} paper protect RELIANCE stop=1152 target=1400
  ${APP_NAME} paper cancel P3
  ${APP_NAME} paper trades
  ${APP_NAME} paper exit RELIANCE                 sell all of it now, in place of its stop and target
  ${APP_NAME} paper buy NIFTY-29DEC26-25500-CE 1  an option, in lots (also limit=, stop=, target=)
  ${APP_NAME} paper sell NIFTY-29DEC26-25700-CE 1 only when a bought option covers it (a spread)
  ${APP_NAME} paper limits position=25 daily-loss=3 options=10 orders=20
  ${APP_NAME} paper reset --yes                  put the account aside and start over

A limit order is for the day; add "gtc" to keep it until cancelled.
Swing rules that trade in this account: ${APP_NAME} swing help`;

class Misuse extends Error {}

/** `name=number` words by name; any other word, or a name not in `allowed`, is misuse. */
function settings<Name extends string>(
  words: readonly string[],
  allowed: readonly Name[],
): Partial<Record<Name, number>> {
  const found: Partial<Record<Name, number>> = {};
  for (const word of words) {
    const [name, given, ...more] = word.split("=");
    const value = Number(given?.replaceAll(",", ""));
    if (!allowed.includes(name as Name) || !given || more.length || !Number.isFinite(value))
      throw new Misuse(
        `"${word}" is not understood here; it takes ${allowed.map((one) => `${one}=…`).join(", ")}.`,
      );
    found[name as Name] = value;
  }
  return found;
}

export async function paper(
  words: readonly string[],
  yes: boolean,
  paths: Paths,
  broker?: PaperBroker,
): Promise<number> {
  if (MARKET !== "in") {
    toErr("Paper trading is for the Indian market; unset TRADINGAGENTS_MARKET to use it.\n");
    return EXIT_USAGE;
  }
  const account = broker ?? new PaperBroker(paths.home, indianMarket());
  const [action = "status", ...rest] = words;
  try {
    switch (action) {
      case "status":
        return print(accountText(await account.view()));
      case "trades":
        return print(tradesText(await account.view()));
      case "start": {
        const cash = Number((rest[0] ?? "1000000").replaceAll(",", ""));
        await account.open(cash);
        return print(accountText(await account.view()));
      }
      case "buy":
      case "sell": {
        const [symbol, count, ...options] = rest;
        if (!symbol || !count) throw new Misuse(`Say what and how many: ${action} RELIANCE 10`);
        const gtc = options.some((word) => word.toLowerCase() === "gtc");
        const { limit, stop, target } = settings(
          options.filter((word) => word.toLowerCase() !== "gtc"),
          action === "buy" ? (["limit", "stop", "target"] as const) : (["limit"] as const),
        ) as Partial<Record<"limit" | "stop" | "target", number>>;
        const placed = await account.place({
          symbol,
          side: action === "buy" ? "BUY" : "SELL",
          quantity: Number(count.replaceAll(",", "")),
          type: limit === undefined ? "MARKET" : "LIMIT",
          price: limit,
          validity: gtc ? "GTC" : undefined,
          stop,
          target,
          by: "user",
        });
        return print(`Placed ${orderLine(placed.order)}\n\n${accountText(placed.view)}`);
      }
      case "protect": {
        const [symbol, ...options] = rest;
        if (!symbol) throw new Misuse("Say which share: protect RELIANCE stop=1152");
        return print(
          accountText(await account.protect(symbol, settings(options, ["stop", "target"] as const), "user")),
        );
      }
      case "exit": {
        if (!rest[0]) throw new Misuse("Say which share: exit RELIANCE");
        const left = await account.exit(rest[0], "sold on request", "user");
        return print(`Placed ${orderLine(left.order)}\n\n${accountText(left.view)}`);
      }
      case "cancel": {
        if (!rest[0]) throw new Misuse("Name the order: cancel P3");
        return print(accountText(await account.cancel(rest[0])));
      }
      case "limits": {
        const given = settings(rest, ["position", "daily-loss", "options", "orders"] as const);
        const change: Partial<Limits> = {
          ...(given.position !== undefined ? { position: given.position } : {}),
          ...(given["daily-loss"] !== undefined ? { dailyLoss: given["daily-loss"] } : {}),
          ...(given.options !== undefined ? { options: given.options } : {}),
          ...(given.orders !== undefined ? { orders: given.orders } : {}),
        };
        if (rest.length) await account.setLimits(change);
        return print(accountText(await account.view()));
      }
      case "reset":
        if (!yes)
          throw new Misuse(
            `This ends the account and its record is put aside. To do it: ${APP_NAME} paper reset --yes`,
          );
        return print(
          `The account was put aside as ${await account.reset()}. Open a new one with: ${APP_NAME} paper start 1000000`,
        );
      case "help":
        return print(HELP);
      default:
        throw new Misuse(`Unknown: paper ${action}\n\n${HELP}`);
    }
  } catch (error) {
    toErr(`${errorText(error)}\n`);
    return error instanceof Misuse ? EXIT_USAGE : error instanceof PaperRefusal ? 1 : 1;
  }
}
