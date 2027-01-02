// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** `options` and `stocks`: option strategies and the user's own list of shares, from the command line. */
import type { Paths } from "../config/index.js";
import { APP_NAME, errorText } from "../contracts/index.js";
import { MARKET } from "../contracts/market.js";
import { expiryDay } from "../contracts/option.js";
import { DataError } from "../data/errors.js";
import { Upstox } from "../data/india/upstox.js";
import { managedOf, OptionDesk, SCANNED, strategyOf } from "../options/desk.js";
import { liveText, OPTION_TACTICS } from "../options/live.js";
import { liveOptions, replayOptions } from "../options/live-run.js";
import {
  compareText,
  pastText,
  pickText,
  planText,
  replayText,
  scanText,
  strategiesText,
  vrpText,
} from "../options/report.js";
import { optionFrame } from "../options/screen.js";
import { type PastResult, STRATEGIES } from "../options/strategies.js";
import { watchOptions } from "../options/watch.js";
import { PaperBroker, PaperRefusal } from "../paper/broker.js";
import { indianMarket } from "../paper/market.js";
import { accountText } from "../paper/report.js";
import { SwingDesk } from "../swing/desk.js";
import { changeStocks, readStocks, stocksText } from "../swing/stocks.js";
import { changed } from "../swing/tools.js";
import { optionChainTool } from "../tools/options.js";
import { EXIT_USAGE } from "./args.js";
import { print, toErr } from "./output.js";

const HELP = `Option strategies on NSE: planned on prices now, tested on past expiries, traded in the paper account.

  ${APP_NAME} options strategies                     what each strategy is for
  ${APP_NAME} options chain NIFTY [expiry=29DEC26]   prices, implied volatility and open interest around the money
  ${APP_NAME} options plan NIFTY iron-condor         its legs, cost, most it can lose and make, breakevens
  ${APP_NAME} options test NIFTY iron-condor         what it made over the past year's expiries (months=12 days=7)
  ${APP_NAME} options test NIFTY all                 every strategy side by side, best first
  ${APP_NAME} options trade NIFTY iron-condor        place it in the paper account (lots=1)
  ${APP_NAME} options close NIFTY                    close all paper options on NIFTY
  ${APP_NAME} options auto NIFTY                     the strategy chosen for the market as it is now, with its plan
  ${APP_NAME} options auto NIFTY trade               ... and place it in the paper account (lots=1 expiry=05JAN27)
  ${APP_NAME} options scan [RELIANCE TCS ...]         the chooser's pick for the two indices and the most traded share options
  ${APP_NAME} options open [RELIANCE TCS ...]         scan, and open on paper the best picks the account has room for
  ${APP_NAME} options manage                         close paper options past half their most gain or half their most loss
  ${APP_NAME} options vrp NIFTY [months=36 days=7]    what options priced in against what happened, and what selling it earned
  ${APP_NAME} options replay NIFTY                   the past year replayed as if live: chosen, followed and closed day by day
  ${APP_NAME} options watch [NIFTY]                  a live screen: the paper options leg by leg and a chain, tick by tick
                                                     (strikes=12 expiry=05JAN27; "none" for no chain; once: printed a single time)
  ${APP_NAME} options tactics                        the tactics run on the live tick feed
  ${APP_NAME} options live [NIFTY]                   those tactics on live ticks until the close: virtual money, an account
                                                     of their own (expiry=05JAN27 strikes=12 norecord)
  ${APP_NAME} options live NIFTY replay=2026-12-31   a recorded day's ticks through the tactics again

Strategies: ${STRATEGIES.map((one) => one.id).join(", ")}.
Single options of your own choosing: ${APP_NAME} paper buy NIFTY-29DEC26-25500-CE 1`;

const STOCKS_HELP = `Your own list of shares for the swing rules and the watcher.

  ${APP_NAME} stocks                    the list
  ${APP_NAME} stocks add IRCTC ZOMATO   trade these beside the index's shares
  ${APP_NAME} stocks remove IRCTC       take them off the list (or off the blocked ones)
  ${APP_NAME} stocks block ADANIENT     never buy these

"mine" as a list means your own shares alone: ${APP_NAME} swing scan mine`;

class Misuse extends Error {}

const failed = (error: unknown): number => {
  if (!(error instanceof Misuse || error instanceof PaperRefusal || error instanceof DataError)) throw error;
  toErr(`${errorText(error)}\n`);
  return error instanceof Misuse ? EXIT_USAGE : 1;
};
const indian = (what: string): boolean => {
  if (MARKET === "in") return true;
  toErr(`${what} are for the Indian market; unset TRADINGAGENTS_MARKET to use them.\n`);
  return false;
};

/** `name=value` words by name. */
function named(words: readonly string[], allowed: readonly string[]): Record<string, string> {
  const found: Record<string, string> = {};
  for (const word of words) {
    const [name, value, ...more] = word.split("=");
    if (!name || !allowed.includes(name) || !value || more.length)
      throw new Misuse(
        `"${word}" is not understood here; it takes ${allowed.map((one) => `${one}=…`).join(", ")}.`,
      );
    found[name] = value;
  }
  return found;
}
const whole = (text: string | undefined, fallback: number, name: string, most: number): number => {
  const value = text === undefined ? fallback : Number(text);
  if (!Number.isInteger(value) || value < 1 || value > most)
    throw new Misuse(`${name} is a whole number from 1 to ${most}.`);
  return value;
};

export async function options(words: readonly string[], paths: Paths): Promise<number> {
  if (!indian("Option strategies")) return EXIT_USAGE;
  const [action = "help", symbol, ...rest] = words;
  try {
    if (action === "help") return print(HELP);
    if (action === "strategies") return print(strategiesText());
    const desk = new OptionDesk({ home: paths.home });
    const broker = () => new PaperBroker(paths.home, indianMarket());
    if (action === "scan") return print(scanText(await desk.scan(symbol ? [symbol, ...rest] : SCANNED)));
    if (action === "open") {
      const done = await desk.open(broker(), symbol ? [symbol, ...rest] : SCANNED, "user");
      return print(done.length ? done.join("\n") : "The market is closed: nothing is opened now.");
    }
    if (action === "manage") {
      const account = broker();
      const done = await desk.manage(account, "user");
      const view = await account.view();
      const state = managedOf(view).map(
        (one) =>
          `${one.underlying} (${one.expiry}): at ₹${Math.round(one.gain).toLocaleString("en-IN")}; closes at ₹${Math.round(one.target).toLocaleString("en-IN")} or ₹${Math.round(one.stop).toLocaleString("en-IN")}`,
      );
      return print(
        [
          ...(done.length
            ? done
            : [view.session.open ? "Nothing to close now." : "The market is closed: nothing is closed now."]),
          ...state,
        ].join("\n"),
      );
    }
    if (action === "tactics")
      return print(
        `Option tactics on the live tick feed (virtual money; each position's loss has a limit; all closed by 15:15):\n${OPTION_TACTICS.map((one) => `  ${one.id.padEnd(17)} ${one.about}`).join("\n")}`,
      );
    if (action === "live") {
      const words = symbol ? [symbol, ...rest] : [];
      const given = named(
        words.filter((word) => word.includes("=")),
        ["expiry", "strikes", "replay"],
      );
      const name = words.find((word) => !word.includes("=") && word.toLowerCase() !== "norecord") ?? "NIFTY";
      const say = (line: string) => process.stdout.write(`${line}\n`);
      if (given.replay) {
        const done = await replayOptions({ home: paths.home, underlying: name, day: given.replay, say });
        return print(
          `\nOPTION TACTICS ${done.underlying} ${done.day} (recorded): ${done.ticks} ticks, expiry ${done.expiry}, one lot of ${done.lot}.\n${liveText(done.trades, OPTION_TACTICS)}`,
        );
      }
      let stopped = false;
      let wake = () => {};
      const stop = () => {
        stopped = true;
        wake();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        const done = await liveOptions({
          home: paths.home,
          upstox: new Upstox({ home: paths.home }),
          underlying: name,
          expiry: given.expiry,
          strikes: whole(given.strikes, 12, "strikes", 40),
          record: !words.some((word) => word.toLowerCase() === "norecord"),
          say,
          stopped: () => stopped,
          wait: (ms) =>
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, ms);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            }),
        });
        return print(
          `\nOPTION TACTICS ${done.underlying} ${done.day}: ${done.ticks} ticks, expiry ${done.expiry}, one lot of ${done.lot}.\n${liveText(done.trades, OPTION_TACTICS)}\nThe trades are in ${paths.home}/options-live/${done.day}-${done.underlying}.json.`,
        );
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
    }
    if (action === "watch") {
      const words = symbol ? [symbol, ...rest] : [];
      const once = words.some((word) => word.toLowerCase() === "once");
      const given = named(
        words.filter((word) => word.includes("=")),
        ["expiry", "strikes"],
      );
      const name = words.find((word) => !word.includes("=") && word.toLowerCase() !== "once") ?? "NIFTY";
      const strikes = whole(given.strikes, 12, "strikes", 40);
      // A screen needs a terminal: into a file or a pipe it is printed once, without colours.
      const screen = process.stdout.isTTY === true && !once;
      let stopped = false;
      let wake = () => {};
      const stop = () => {
        stopped = true;
        wake();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      if (screen) process.stdout.write("\x1b[?1049h\x1b[?25l");
      try {
        await watchOptions({
          home: paths.home,
          upstox: new Upstox({ home: paths.home }),
          underlying: name.toLowerCase() === "none" ? undefined : name,
          expiry: given.expiry,
          strikes,
          once: !screen,
          stopped: () => stopped,
          wait: (ms) =>
            new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, ms);
              wake = () => {
                clearTimeout(timer);
                resolve();
              };
            }),
          draw: (view) => {
            const lines = optionFrame({
              ...view,
              now: Date.now(),
              strikes,
              rows: screen ? (process.stdout.rows ?? 50) : 200,
              columns: screen ? (process.stdout.columns ?? 160) : 400,
              colour: screen,
            });
            process.stdout.write(
              screen ? `\x1b[H${lines.join("\x1b[K\n")}\x1b[K\x1b[J` : `${lines.join("\n")}\n`,
            );
          },
        });
      } finally {
        if (screen) process.stdout.write("\x1b[?25h\x1b[?1049l");
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
      return 0;
    }
    if (!symbol) throw new Misuse(`Name the underlying: options ${action} NIFTY`);
    if (action === "chain") {
      const given = named(rest, ["expiry", "strikes"]);
      const tool = optionChainTool({
        chain: async (underlying, query, call) => ({
          data: await desk.chain(underlying, query.expiry, call?.signal),
          source: "NSE",
          notes: [],
          after: [],
        }),
      });
      const input = tool.input.parse({
        symbol,
        ...(given.expiry ? { expiry: given.expiry } : {}),
        strikes: whole(given.strikes, 8, "strikes", 40),
      });
      const answer = await tool.run(input, {
        signal: new AbortController().signal,
        emit() {},
        clock: () => new Date(),
      } as never);
      if (!("payload" in answer)) throw new Misuse("The chain could not be shown.");
      return print((tool.render?.(answer.payload, { room: 20_000 } as never) ?? []).join("\n"));
    }
    if (action === "close") {
      const { done, view } = await desk.close(broker(), symbol, "user");
      return print([...done, "", accountText(view)].join("\n"));
    }
    if (action === "vrp") {
      const given = named(rest, ["months", "days"]);
      return print(
        vrpText(
          await desk.vrp(symbol, whole(given.months, 36, "months", 60), whole(given.days, 7, "days", 45)),
        ),
      );
    }
    if (action === "replay") {
      const given = named(rest, ["months", "days"]);
      return print(
        replayText(
          await desk.replay(symbol, whole(given.months, 12, "months", 36), whole(given.days, 7, "days", 45)),
        ),
      );
    }
    if (action === "auto") {
      const place = rest[0]?.toLowerCase() === "trade";
      const given = named(place ? rest.slice(1) : rest, ["lots", "expiry"]);
      const expiry = given.expiry ? expiryDay(given.expiry) : undefined;
      if (given.expiry && !expiry) throw new Misuse("Give the expiry as a date such as 29DEC26.");
      const pick = await desk.pick(symbol, { expiry, lots: whole(given.lots, 1, "lots", 50) });
      if (!place) return print(pickText(pick));
      const { done, view } = await desk.trade(
        broker(),
        pick.plan,
        "user",
        `auto: ${pick.plan.strategy.name}`,
      );
      return print([pickText(pick), "", ...done, "", accountText(view)].join("\n"));
    }
    const [id, ...more] = rest;
    if (!id) throw new Misuse(`Name the strategy: options ${action} ${symbol} iron-condor`);
    if (action === "test" && id.toLowerCase() === "all") {
      const given = named(more, ["months", "days"]);
      const [months, days] = [whole(given.months, 12, "months", 36), whole(given.days, 7, "days", 45)];
      const results: PastResult[] = [];
      for (const one of STRATEGIES) results.push(await desk.test(one, symbol, months, days));
      return print(compareText(results));
    }
    const strategy = strategyOf(id);
    if (action === "test") {
      const given = named(more, ["months", "days"]);
      return print(
        pastText(
          await desk.test(
            strategy,
            symbol,
            whole(given.months, 12, "months", 36),
            whole(given.days, 7, "days", 45),
          ),
        ),
      );
    }
    if (action !== "plan" && action !== "trade") throw new Misuse(`Unknown: options ${action}\n\n${HELP}`);
    const given = named(more, ["lots", "expiry"]);
    const expiry = given.expiry ? expiryDay(given.expiry) : undefined;
    if (given.expiry && !expiry) throw new Misuse("Give the expiry as a date such as 29DEC26.");
    const plan = await desk.plan(strategy, symbol, { expiry, lots: whole(given.lots, 1, "lots", 50) });
    if (action === "plan") return print(planText(plan));
    const { done, view } = await desk.trade(broker(), plan, "user");
    return print([planText(plan), "", ...done, "", accountText(view)].join("\n"));
  } catch (error) {
    return failed(error);
  }
}

export async function stocks(words: readonly string[], paths: Paths): Promise<number> {
  if (!indian("The lists of shares")) return EXIT_USAGE;
  const [action = "list", ...given] = words;
  try {
    if (action === "help") return print(STOCKS_HELP);
    if (action === "list") return print(stocksText(await readStocks(paths.home)));
    if (!["add", "remove", "block"].includes(action))
      throw new Misuse(`Unknown: stocks ${action}\n\n${STOCKS_HELP}`);
    const symbols = given.map((one) => one.toUpperCase().replace(/^NSE:/, ""));
    if (!symbols.length) throw new Misuse(`Name the shares: stocks ${action} IRCTC`);
    const unknown = action === "remove" ? [] : await new SwingDesk().unknown(symbols);
    if (unknown.length) throw new Misuse(`NSE lists no ${unknown.join(", ")}.`);
    const kind = `${action}_stocks` as "add_stocks" | "remove_stocks" | "block_stocks";
    return print(stocksText(await changeStocks(paths.home, (list) => changed(list, kind, symbols))));
  } catch (error) {
    return failed(error);
  }
}
