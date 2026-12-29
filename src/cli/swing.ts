// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** `swing`: the swing rules from the command line. */
import type { Paths } from "../config/index.js";
import { APP_NAME, errorText } from "../contracts/index.js";
import { MARKET } from "../contracts/market.js";
import { DataError } from "../data/errors.js";
import { PaperBroker, PaperRefusal } from "../paper/broker.js";
import { indianMarket } from "../paper/market.js";
import { accountText } from "../paper/report.js";
import { chartText } from "../swing/chart.js";
import { isRule, ruleOf, SwingDesk, UNIVERSES, type Universe } from "../swing/desk.js";
import { compareText, resultText, rulesText, scanText, systemsText, walkText } from "../swing/report.js";
import { RULES } from "../swing/rules.js";
import { EXIT_USAGE } from "./args.js";
import { print, toErr } from "./output.js";

const HELP = `Swing trading rules over NSE's large shares. Signals come from the last close.

  ${APP_NAME} swing rules                          what each rule does
  ${APP_NAME} swing scan [rule] [list]             shares that meet the rules now, with stop and size
  ${APP_NAME} swing backtest <rule> [list] [years] how a rule did, against just holding the same shares
  ${APP_NAME} swing compare [list] [years]         every rule side by side, with the chance each result is not luck
  ${APP_NAME} swing portfolio [trade]              the monthly portfolio the lab chose; trade brings the paper account to it
  ${APP_NAME} swing rotation [list]                what the momentum rotation would hold now, with each company's figures
  ${APP_NAME} swing systems [list] [years]         the rules beside momentum rotation, pairs and a Bayesian allocation
  ${APP_NAME} swing walk [list] [years]            rules chosen on three years, judged on the next (10 years unless given)
  ${APP_NAME} swing follow <rule> [list]           place the rule's sales and purchases in the paper account
  ${APP_NAME} swing chart VBL [sessions]           daily candles in the terminal, with patterns and the rules' signals

Rules: ${RULES.map((one) => one.id).join(", ")}. Add +candles to buy only when a bullish candlestick
pattern confirms and none is bearish (breakout+candles), or +nobear to drop only bearish candles. The scan also checks
each signal's company: profitable, return on equity, debt, sales (today's figures; not part of a backtest). Lists: ${UNIVERSES.join(", ")} (nifty100 unless given). Years: 5 unless given.
Run follow once a day after 16:00 India time; its orders fill at the next open.`;

class Misuse extends Error {}

export async function swing(words: readonly string[], paths: Paths): Promise<number> {
  if (MARKET !== "in") {
    toErr("The swing rules are for the Indian market; unset TRADINGAGENTS_MARKET to use them.\n");
    return EXIT_USAGE;
  }
  const [action = "help", ...rest] = words;
  // The words after the action in any order: a rule, a list, a number of years.
  if (action === "chart") return chart(rest, paths);
  const rule = rest.find(isRule);
  const universe = (rest.find((word) => UNIVERSES.includes(word.toLowerCase() as Universe))?.toLowerCase() ??
    "nifty100") as Universe;
  const years = Number(
    rest.find((word) => /^\d+(\.\d+)?$/.test(word)) ?? (action === "walk" || action === "systems" ? 10 : 5),
  );
  try {
    const unknown = rest.find(
      (word) =>
        ![rule, universe, "trade"].includes(word.toLowerCase()) &&
        word !== rule &&
        !/^\d+(\.\d+)?$/.test(word),
    );
    if (unknown) throw new Misuse(`"${unknown}" is not a rule, a list or a number of years.\n\n${HELP}`);
    if (!(years >= 1 && years <= 15)) throw new Misuse("Backtests cover 1 to 15 years.");
    const desk = new SwingDesk({ home: paths.home });
    const broker = new PaperBroker(paths.home, indianMarket());
    switch (action) {
      case "help":
        return print(HELP);
      case "rules":
        return print(rulesText());
      case "scan": {
        const [scan, view] = await Promise.all([
          desk.scan(rule ? [ruleOf(rule)] : RULES, universe),
          broker.view().catch((error) => {
            if (error instanceof PaperRefusal) return undefined;
            throw error;
          }),
        ]);
        const exits = view ? await desk.exits(view) : [];
        // The company behind each signal shown, one at a time: the source is asked gently.
        const checks: string[] = [];
        for (const symbol of new Set(scan.signals.slice(0, 15).map((one) => one.symbol))) {
          const { sound, why } = await desk.sound(symbol);
          checks.push(`  ${symbol}: ${sound ? "sound" : "NOT SOUND, the watcher would skip it"}: ${why}`);
        }
        return print(
          [
            scanText(scan, view?.equity ?? 1_000_000, (view?.account.limits.position ?? 25) / 100),
            ...(checks.length ? ["Fundamentals of these (today's figures):", ...checks] : []),
            ...exits.map((one) => `Paper position to sell (${one.rule}): ${one.symbol}, ${one.why}`),
          ].join("\n"),
        );
      }
      case "backtest":
        if (!rule) throw new Misuse(`Name the rule: swing backtest ${RULES[0]?.id}`);
        return print(resultText(await desk.test(ruleOf(rule), universe, years)));
      case "compare":
        return print(compareText(await desk.compare(rule ? [ruleOf(rule)] : RULES, universe, years)));
      case "rotation": {
        const now = await desk.rotation(universe);
        const equity = (await broker.view().catch(() => undefined))?.equity ?? 1_000_000;
        const lines = [
          `Momentum rotation on ${universe} after the close of ${now.date}: the regime is ${now.on ? "ON (hold shares)" : "OFF (hold cash)"}.`,
          `  NIFTY 50 is ${now.aboveAverage ? "above" : "BELOW"} its 200-day average; its volatility is ${(now.volatility * 100).toFixed(1)}% a year (the limit is 25%).`,
          `  The 20 strongest over the year before the last month, in equal parts of ₹${Math.round(equity / 20).toLocaleString("en-IN")}:`,
        ];
        for (const one of now.picks) {
          const { sound, why } = await desk.sound(one.symbol);
          lines.push(
            `  ${one.symbol.padEnd(12)} ₹${one.close.toFixed(2).padStart(10)}  +${(one.rose * 100).toFixed(0)}% in the year  ${Math.floor(equity / 20 / one.close)} shares  ${sound ? "sound" : "NOT SOUND"}: ${why}`,
          );
        }
        lines.push(
          "Rebalanced on each month's first session. Over ten years on top200 it made +14.6% a year with a deepest fall of -42.6%,",
          "against +16.3% and -47.7% for the list held: it is a way to hold strong shares, not a proven edge. Not placed anywhere.",
        );
        return print(lines.join("\n"));
      }
      case "portfolio": {
        if (rest.some((word) => word.toLowerCase() === "trade")) {
          const { done, view } = await desk.rebalance(broker, "user");
          return print([...done, "", accountText(view)].join("\n"));
        }
        const now = await desk.portfolio();
        const equity = (await broker.view().catch(() => undefined))?.equity ?? 1_000_000;
        return print(
          [
            `Monthly portfolio from the close of ${now.date}; the regime is on for ${now.on} of ${now.configs.length} configurations.`,
            ...now.targets.map(
              (one) =>
                `  ${one.symbol.padEnd(12)}${(one.weight * 100).toFixed(1).padStart(5)}%  ₹${one.close.toFixed(2).padStart(10)}  ${Math.floor((one.weight * 0.97 * equity) / one.close)} shares`,
            ),
            `  In shares: ${(now.targets.reduce((sum, one) => sum + one.weight, 0) * 100).toFixed(0)}%; the rest stays in cash.`,
            "The configurations, in equal parts:",
            ...now.configs.map((one) => `  ${one}`),
            "To place it in the paper account: swing portfolio trade",
          ].join("\n"),
        );
      }
      case "systems":
        return print(systemsText(await desk.systems(universe, years)));
      case "walk":
        return print(walkText(await desk.walk(RULES, universe, years)));
      case "follow": {
        if (!rule) throw new Misuse(`Name the rule: swing follow ${RULES[0]?.id}`);
        const { done, view } = await desk.follow(broker, ruleOf(rule), universe, "user");
        return print([...done, "", accountText(view)].join("\n"));
      }
      default:
        throw new Misuse(`Unknown: swing ${action}\n\n${HELP}`);
    }
  } catch (error) {
    if (!(error instanceof Misuse || error instanceof PaperRefusal || error instanceof DataError))
      throw error;
    toErr(`${errorText(error)}\n`);
    return error instanceof Misuse ? EXIT_USAGE : 1;
  }
}

async function chart(words: readonly string[], paths: Paths): Promise<number> {
  const [symbol, count = "90"] = words;
  try {
    const sessions = Number(count);
    if (!symbol || !(sessions >= 20 && sessions <= 200))
      throw new Misuse("Name the share, and 20 to 200 sessions if not 90: swing chart VBL 120");
    const prices = await new SwingDesk({ home: paths.home }).prices(symbol, sessions);
    return print(chartText(prices, sessions, Boolean(process.stdout.isTTY) && !process.env.NO_COLOR));
  } catch (error) {
    if (!(error instanceof Misuse || error instanceof PaperRefusal || error instanceof DataError))
      throw error;
    toErr(`${errorText(error)}\n`);
    return error instanceof Misuse ? EXIT_USAGE : 1;
  }
}
