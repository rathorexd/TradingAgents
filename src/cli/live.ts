// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * `live`: a watcher that trades the paper account by the swing rules while it runs. During the session it brings
 * the account up to date every minute, so stops and targets act on the price of the moment; after the close it
 * sells what the rules say to sell and buys their new signals, each one reviewed first by the research agents.
 * Started during a session it first takes the last close's signals it has not yet followed, at the price of the moment.
 * It places paper orders only: nothing here can reach a real broker.
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../config/index.js";
import { APP_NAME, errorText } from "../contracts/index.js";
import { MARKET } from "../contracts/market.js";
import { DataError } from "../data/errors.js";
import { Upstox } from "../data/india/upstox.js";
import { OptionDesk, SCANNED } from "../options/desk.js";
import { PaperBroker, PaperRefusal, type View } from "../paper/broker.js";
import { indianMarket } from "../paper/market.js";
import { accountText } from "../paper/report.js";
import { closesOn, indianDay } from "../paper/session.js";
import type { Result } from "../swing/backtest.js";
import { FILTERS, type Filter, filtered } from "../swing/candles.js";
import { isRule, ruleOf, type Signal, SwingDesk, UNIVERSES, type Universe } from "../swing/desk.js";
import { RULES, type Rule } from "../swing/rules.js";
import { worthy } from "../swing/walk.js";
import { EXIT_USAGE } from "./args.js";
import { print, toErr, toOut } from "./output.js";

/** The most purchases the research agents are asked about in a day. */
const REVIEWS = 6;

const HELP = `A watcher that trades the paper account (virtual money) by the swing rules until you stop it with Ctrl-C.

  ${APP_NAME} live                       choose the rules by their backtests, review each purchase with the research agents
  ${APP_NAME} live breakout trend        follow these rules
  ${APP_NAME} live nifty200 every=30     another list of shares; look every 30 seconds
  ${APP_NAME} live noresearch            buy by the rules alone, without asking the research agents
  ${APP_NAME} live candles               buy only when a bullish candlestick pattern confirms the rule (nobear: drop only bearish ones)
  ${APP_NAME} live nofundamentals        do not check the company's figures before buying
  ${APP_NAME} live portfolio             trade the monthly portfolio the lab chose, rebalanced on each month's first session
  ${APP_NAME} live noopen                open no new option positions; those held are still closed at their levels
  ${APP_NAME} live nooptions             leave the account's options alone: none opened, none closed

While the market is open it checks prices and acts on stops and targets, and closes an option position that has reached
half of the most it can make or lost half of the most it can lose. Once a day it scans the indices and the most traded
share options and opens, on paper, up to 2 positions (4 held at most, each risking at most 1.5% of the account) where
options are clearly dear or cheap against the real moves. After the close (15:50 India time) it places the
rules' sales and purchases for the next open. Started while the market is open, it first acts on the last close's
signals at the price of the moment, leaving out a share already more than 3% above its signal or at its stop.
It opens a paper account with ₹10 lakh when there is none.
Each review by the research agents is one question to your model, at most ${REVIEWS} a day.`;

const REVIEW_MS = 8 * 60_000;
/** India's clock times between which the watcher opens option positions. */
const OPTIONS_FROM = "09:30";
const OPTIONS_UNTIL = "15:00";
const STATE = "live.json";
/** A rule is followed when its backtest made at least this much for each rupee lost. */
const IST_MS = 5.5 * 3_600_000;
/** During the session a share this far above its signal's close is no longer bought. */
const CHASE = 0.03;

type State = {
  followed?: string;
  signals?: string;
  opened?: string;
  portfolio?: string;
  verdicts: Record<string, { buy: boolean; why: string }>;
};
class Misuse extends Error {}

const clock = () => new Date(Date.now() + IST_MS).toISOString().slice(11, 16);
const say = (text: string) => toOut(`${clock()}  ${text}\n`);
const money = (value: number) => `₹${value.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

/** The rules whose backtest was worth following, with what each did. */
export function worthFollowing(results: readonly Result[]): { rules: string[]; lines: string[] } {
  const percent = (value: number) => `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;
  const lines = results.map(
    (one) =>
      `${one.rule}: ${percent(one.own.yearly)} a year, deepest fall ${percent(one.own.deepest)}, ${one.profitFactor?.toFixed(2) ?? "-"} made for each rupee lost; holding the same shares ${percent(one.held.yearly)} a year, fall ${percent(one.held.deepest)}`,
  );
  const rules = results.filter(worthy).map((one) => one.rule);
  return { rules, lines };
}

/** Why a signal of the last close is no longer worth buying at `price`, or null when it still is. */
export function tooLate(signal: Pick<Signal, "close" | "stop">, price: number): string | null {
  if (price <= signal.stop) return `it is at ₹${price}, at or below its stop ₹${signal.stop}`;
  if (price > signal.close * (1 + CHASE))
    return `it is at ₹${price}, more than ${CHASE * 100}% above the ₹${signal.close} of its signal`;
  return null;
}

/** The line that tells the account's state, to print when it changes. */
function statusOf(view: View): string {
  const { account, holdings, equity, session } = view;
  const held = holdings
    .map(
      (one) =>
        `${one.key.replace(/^(XNSE|NFO):/, "")} ${one.gain >= 0 ? "+" : "-"}${money(Math.abs(one.gain))}`,
    )
    .join(", ");
  return `${session.open ? "open" : "closed"} | value ${money(equity)} (${((equity / account.startingCash - 1) * 100).toFixed(2)}%) | ${held || "no holdings"} | ${account.open.length} orders waiting`;
}

/** What the research agents say of buying `signal`: the question is asked of this program in a process of its own. */
function review(signal: Signal): Promise<{ buy: boolean; why: string } | { failed: string }> {
  const question =
    `A swing trading rule (${signal.rule}) signals buying ${signal.symbol} for a paper account: closed at ₹${signal.close} on ${signal.date}, stop at ₹${signal.stop}; ${signal.why}. ` +
    "Check quickly, in few tool calls: whether results or a board meeting fall within the next 10 sessions, whether the last two weeks brought seriously bad news " +
    "(fraud, a regulator's action, a pledge, a downgrade, a large one-off loss), and whether the market's direction agrees. " +
    "Do not place or cancel any order. Answer in under 100 words, and end with one line that is exactly VERDICT: BUY or VERDICT: SKIP.";
  const script = process.argv[1];
  const args = [
    ...(script && /\.(js|tsx?)$/.test(script) ? [script] : []),
    "-p",
    question,
    "--limit",
    "question.time=6m",
  ];
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { timeout: REVIEW_MS, maxBuffer: 4_000_000 },
      (error, stdout, stderr) => {
        const verdict = /VERDICT:\s*(BUY|SKIP)/i.exec(stdout);
        if (!verdict) {
          resolve({
            failed: (stderr || errorText(error) || "it gave no verdict").trim().split("\n")[0] ?? "",
          });
          return;
        }
        const why = stdout.slice(0, verdict.index).trim().replace(/\s+/g, " ").slice(-600);
        resolve({ buy: verdict[1]?.toUpperCase() === "BUY", why });
      },
    );
  });
}

export async function live(words: readonly string[], paths: Paths): Promise<number> {
  if (MARKET !== "in") {
    toErr("The watcher is for the Indian market; unset TRADINGAGENTS_MARKET to use it.\n");
    return EXIT_USAGE;
  }
  if (words[0] === "help") return print(HELP);
  let every = 60;
  let research = true;
  let options = true;
  let opening = true;
  let portfolio = false;
  let fundamentals = true;
  let filter: Filter | undefined;
  let universe: Universe = "nifty100";
  const named: Rule[] = [];
  try {
    for (const word of words.map((one) => one.toLowerCase())) {
      const seconds = /^every=(\d+)$/.exec(word)?.[1];
      if (seconds) every = Number(seconds);
      else if (word === "noresearch") research = false;
      else if (word === "nooptions") options = false;
      else if (word === "noopen") opening = false;
      else if (word === "portfolio") portfolio = true;
      else if (UNIVERSES.includes(word as Universe)) universe = word as Universe;
      else if (word === "nofundamentals") fundamentals = false;
      else if (FILTERS.includes(word as Filter)) filter = word as Filter;
      else if (isRule(word)) named.push(ruleOf(word));
      else throw new Misuse(`"${word}" is not understood here.\n\n${HELP}`);
    }
    if (!(every >= 3 && every <= 3600)) throw new Misuse("Look every 3 to 3600 seconds.");
  } catch (error) {
    if (!(error instanceof Misuse)) throw error;
    toErr(`${error.message}\n`);
    return EXIT_USAGE;
  }

  const desk = new SwingDesk({ home: paths.home });
  const optionDesk = new OptionDesk();
  const market = indianMarket();
  const upstox = await new Upstox({ home: paths.home }).available();
  if (!upstox && every < 15) {
    toErr(
      "Without an Upstox token prices come from NSE and Yahoo, which allow a look every 15 seconds at most.\n",
    );
    return EXIT_USAGE;
  }
  const broker = new PaperBroker(paths.home, market);
  const file = join(paths.home, "paper", STATE);
  const state: State = await fs.readFile(file, "utf8").then(
    (text) => ({ verdicts: {}, ...(JSON.parse(text) as Partial<State>) }),
    () => ({ verdicts: {} }),
  );
  const keep = () => fs.writeFile(file, JSON.stringify(state), { mode: 0o600 });

  let stopped = false;
  let wake = () => {};
  const stop = () => {
    stopped = true;
    wake();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const rest = (seconds: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, seconds * 1000);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  try {
    say("PAPER TRADING: virtual money, real prices. No order here reaches a real broker. Ctrl-C stops it.");
    say(
      upstox ? "Prices of the moment come from Upstox." : "Prices come from NSE and Yahoo (no Upstox token).",
    );
    try {
      await broker.view();
    } catch (error) {
      if (!(error instanceof PaperRefusal) || !/No paper account/.test(error.message)) throw error;
      await broker.open(1_000_000);
      say("Opened a paper account with ₹10,00,000.");
    }

    // The candle filter, when asked for, goes on every rule that does not name one itself.
    const sifted = (rule: Rule) => (filter && !rule.id.includes("+") ? filtered(rule, filter) : rule);
    let rules = named.map(sifted);
    if (portfolio && !rules.length)
      say(
        "Trading the monthly portfolio the lab chose (swing portfolio); no swing rule is followed beside it.",
      );
    else if (!rules.length) {
      say(`Testing the rules on ${universe} over five years to choose which to follow...`);
      const results: Result[] = [];
      for (const rule of RULES) results.push(await desk.test(sifted(rule), universe, 5));
      const chosen = worthFollowing(results);
      for (const line of chosen.lines) say(`  ${line}`);
      rules = chosen.rules.map(ruleOf);
      if (!rules.length) {
        say(
          "No rule was worth following on these shares, so there is nothing to trade by. Name a rule to follow it anyway.",
        );
        return 1;
      }
      say("None of this promises the future, and the list of shares flatters all of these numbers.");
    }
    say(
      `Following ${rules.map((one) => one.id).join(" and ") || "the portfolio"} on ${universe}; looking every ${every}s${research ? `; purchases are reviewed by the research agents (at most ${REVIEWS} a day)` : ""}.`,
    );

    let shown = "";
    let reviewsOn = "";
    let reviews = 0;
    const vet = async (signal: Signal) => {
      const id = `${signal.date} ${signal.rule} ${signal.symbol}`;
      const known = state.verdicts[id];
      if (known) return known;
      if (reviewsOn !== signal.date) [reviewsOn, reviews] = [signal.date, 0];
      if (reviews >= REVIEWS) return { buy: false, why: `the day's ${REVIEWS} reviews are used up` };
      reviews++;
      say(`Asking the research agents about ${signal.symbol} (${signal.rule})...`);
      const answer = await review(signal);
      if ("failed" in answer) {
        // Without a review the rule alone decides, as it was tested.
        research = false;
        say(
          `The research agents could not be asked (${answer.failed}); buying by the rules alone from here.`,
        );
        return { buy: true, why: "not reviewed" };
      }
      state.verdicts[id] = answer;
      await keep();
      return answer;
    };

    // During the session: the price of the moment decides first, then the research agents.
    const timely = async (signal: Signal) => {
      let price: number;
      try {
        price = (await market.price(`XNSE:${signal.symbol}`)).price;
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        return { buy: false, why: `its price could not be read (${error.message})` };
      }
      const late = tooLate(signal, price);
      if (late) return { buy: false, why: late };
      return research ? vet(signal) : { buy: true, why: `at ₹${price} it is still near its signal` };
    };
    // Before either: the company itself, by today's figures.
    type Vet = (signal: Signal) => Promise<{ buy: boolean; why: string }>;
    const soundly = (next: Vet | undefined): Vet | undefined =>
      fundamentals
        ? async (signal) => {
            const { sound, why } = await desk.sound(signal.symbol);
            if (!sound) return { buy: false, why: `fundamentals: ${why}` };
            return next ? next(signal) : { buy: true, why: `fundamentals: ${why}` };
          }
        : next;
    let caughtUp = "";

    while (!stopped) {
      let open = false;
      try {
        const view = await broker.view();
        open = view.session.open;
        for (const line of view.news) say(line);
        const status = statusOf(view);
        if (status !== shown) say(status);
        shown = status;
        if (open && options) {
          for (const line of await optionDesk.manage(broker, "user")) say(line);
          // Once a day, from a quarter of an hour after the open (the first prices are wide): new option positions.
          const day = indianDay(Date.now());
          if (opening && state.opened !== day && clock() >= OPTIONS_FROM && clock() < OPTIONS_UNTIL) {
            say("options: scanning for positions to open (about a minute)");
            for (const line of await optionDesk.open(broker, SCANNED, "user")) say(line);
            state.opened = day;
            await keep();
          }
        }
        // During a session, once: the signals of the last close, when they were not followed after it.
        const today = indianDay(Date.now());
        // The monthly portfolio: once when first started, then on each month's first session, five minutes in.
        if (open && portfolio && state.portfolio !== today.slice(0, 7) && clock() >= "09:20") {
          say("Bringing the account to the monthly portfolio...");
          const { done } = await desk.rebalance(broker, "user");
          for (const line of done) say(`  ${line}`);
          state.portfolio = today.slice(0, 7);
          await keep();
        }
        if (open && rules.length && caughtUp !== today) {
          const { date } = await desk.scan(rules, universe);
          if (state.signals !== date) {
            say(`The signals of ${date} were not followed yet: acting on them at the prices of now...`);
            for (const rule of rules) {
              if (stopped) break;
              const { done } = await desk.follow(broker, rule, universe, "user", undefined, soundly(timely));
              for (const line of done) say(`  ${rule.id}: ${line}`);
            }
            if (!stopped) {
              state.signals = date;
              await keep();
              say("Done; these orders fill at the next look.");
            }
          }
          if (!stopped) caughtUp = today;
          continue;
        }
        // After the close, once for each session: tomorrow's orders.
        const session = desk.lastSession();
        const settled =
          Date.now() >= closesOn(indianDay(Date.now())) + 20 * 60_000 || session < indianDay(Date.now());
        if (!open && rules.length && settled && state.followed !== session) {
          say(`The session of ${session} is over: looking for what the rules sell and buy...`);
          for (const rule of rules) {
            if (stopped) break;
            const { done, date } = await desk.follow(
              broker,
              rule,
              universe,
              "user",
              undefined,
              soundly(research ? vet : undefined),
            );
            state.signals = date;
            for (const line of done) say(`  ${rule.id}: ${line}`);
          }
          if (!stopped) {
            state.followed = session;
            // Verdicts of older days are of no more use.
            for (const id of Object.keys(state.verdicts))
              if (!id.startsWith(session)) delete state.verdicts[id];
            await keep();
            say(`Done; orders fill at the next open. The market is closed until ${view.session.date} 09:15.`);
          }
        }
      } catch (error) {
        // The sources fail now and then; the watcher goes on and tries again.
        if (!(error instanceof DataError || error instanceof PaperRefusal)) throw error;
        say(`could not look this time (${error.message}); trying again`);
      }
      if (!stopped) await rest(open ? every : 300);
    }
    say("Stopped. Open orders stay in the account and are checked the next time it is looked at.");
    toOut(`\n${accountText(await broker.view())}\n`);
    return 0;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
