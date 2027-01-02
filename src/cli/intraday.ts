// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** `upstox` and `intraday`: the Upstox connection, its tick feed, and the intraday tactics tested and run on it. */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import type { Paths } from "../config/index.js";
import { APP_NAME } from "../contracts/index.js";
import { DataError } from "../data/errors.js";
import { TOKEN_FILE, tokenEnds, Upstox } from "../data/india/upstox.js";
import { UpstoxFeed } from "../data/india/upstox-feed.js";
import { LIMITS, type Outcome } from "../intraday/book.js";
import { candleChart } from "../intraday/chart.js";
import { IntradayDesk, type Tested } from "../intraday/desk.js";
import { frame, type Sort } from "../intraday/screen.js";
import { TACTICS } from "../intraday/tactics.js";
import { EXIT_USAGE } from "./args.js";
import { print, toErr, toOut } from "./output.js";

const UPSTOX_HELP = `Upstox as the live source of prices (read only: no order is sent through it).

  ${APP_NAME} upstox                      whether the token works, and what it reads
  ${APP_NAME} upstox token                save the access token now on the clipboard (it is never shown)
  ${APP_NAME} upstox feed RELIANCE SBIN   ticks as they come, for 20 seconds (seconds=60 for longer)

With a valid token the paper account, the watcher and the option desk take their prices from Upstox.
TRADINGAGENTS_UPSTOX=off turns that off.`;
const INTRADAY_HELP = `Intraday tactics on Upstox data: virtual money, an account of their own, closed every day by 15:20.

  ${APP_NAME} intraday tactics                    what each tactic does
  ${APP_NAME} intraday test [shares=40] [months=6]  every tactic on past one-minute candles
  ${APP_NAME} intraday live [shares=40] [norecord]  the tactics on the live tick feed until the close; ticks are recorded
  ${APP_NAME} intraday watch [sort=move|ticks]    the session as a live screen: every share tick by tick, and what the tactics hold
  ${APP_NAME} intraday watch 2026-12-30 [once]    a recorded day as it ended; once: the screen printed a single time
  ${APP_NAME} intraday replay 2026-12-30          a recorded day's ticks through the tactics again
  ${APP_NAME} intraday chart RELIANCE [minutes=5]  today's candles as a live chart in the terminal: a share, NIFTY,
                                                  or an option (NIFTY-05JAN27-24600-CE); once: drawn a single time`;

const IST_MS = 5.5 * 3_600_000;
const clock = () => new Date(Date.now() + IST_MS).toISOString().slice(11, 19);
const say = (line: string) => toOut(`${clock()}  ${line}\n`);
const money = (value: number) =>
  `${value < 0 ? "-" : "+"}₹${Math.abs(value).toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;
const numberOf = (words: readonly string[], name: string, fallback: number) => {
  const found = words
    .map((word) => new RegExp(`^${name}=(\\d+)$`).exec(word.toLowerCase())?.[1])
    .find(Boolean);
  return found ? Number(found) : fallback;
};

export async function upstox(words: readonly string[], paths: Paths): Promise<number> {
  const client = new Upstox({ home: paths.home });
  const action = words[0]?.toLowerCase() ?? "status";
  try {
    if (action === "help") return print(UPSTOX_HELP);
    if (action === "token") {
      const text = await new Promise<string>((resolve) =>
        execFile(
          "powershell.exe",
          ["-NoProfile", "-Command", "Get-Clipboard"],
          { timeout: 15_000 },
          (_error, out) => resolve(String(out ?? "")),
        ),
      );
      const token = text.replace(/\s+/g, "");
      if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) {
        toErr(
          "The clipboard does not hold an access token (a long text with two dots in it). Copy it in the browser and run this again.\n",
        );
        return 1;
      }
      const file = join(paths.home, TOKEN_FILE);
      await fs.writeFile(file, token, { mode: 0o600 });
      await fs.chmod(file, 0o600);
      const ends = tokenEnds(token);
      return print(
        `Saved (${token.length} characters${ends ? `, good until ${new Date(ends + IST_MS).toISOString().slice(0, 16).replace("T", " ")} India time` : ""}). Check it with: ${APP_NAME} upstox`,
      );
    }
    const token = await client.token();
    if (!token) {
      toErr(
        `There is no valid Upstox access token. Copy it in the browser, then: ${APP_NAME} upstox token\n`,
      );
      return 1;
    }
    if (action === "feed") {
      const symbols = words.slice(1).filter((word) => !word.includes("="));
      const seconds = numberOf(words, "seconds", 20);
      const names = new Map<string, string>();
      for (const symbol of symbols.length ? symbols : ["NIFTY", "RELIANCE"]) {
        const key = await client.keyOf(
          symbol.toUpperCase().includes("-")
            ? symbol
            : symbol.toUpperCase() === "NIFTY"
              ? "NIFTY"
              : `XNSE:${symbol.toUpperCase()}`,
        );
        if (!key) {
          toErr(`Upstox lists no ${symbol}.\n`);
          return 1;
        }
        names.set(key, symbol.toUpperCase());
      }
      const feed = new UpstoxFeed(() => client.feedAddress(), say);
      feed.on((tick, live) =>
        say(
          `${(names.get(tick.key) ?? tick.key).padEnd(12)} ₹${tick.price}${tick.size ? ` x${tick.size}` : ""}${tick.bid ? `  bid ${tick.bid} ask ${tick.ask}` : ""}${tick.iv ? `  iv ${(tick.iv * 100).toFixed(1)}% delta ${tick.delta?.toFixed(2)}` : ""}  traded ${new Date(tick.at + IST_MS).toISOString().slice(11, 23)}${live ? "" : "  (first price)"}`,
        ),
      );
      feed.subscribe([...names.keys()], "full");
      await feed.start();
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      feed.stop();
      const status = Object.entries(feed.segments)
        .filter(([segment]) => segment.startsWith("NSE"))
        .map(([segment, state]) => `${segment} ${state}`)
        .join(", ");
      return print(
        `${feed.stats.ticks} ticks in ${feed.stats.messages} messages over ${seconds}s. ${status}`,
      );
    }
    if (action !== "status") {
      toErr(`${UPSTOX_HELP}\n`);
      return EXIT_USAGE;
    }
    const ends = tokenEnds(token);
    const lines = [
      `Token: valid${ends ? ` until ${new Date(ends + IST_MS).toISOString().slice(0, 10)}` : ""}.`,
    ];
    const started = Date.now();
    const quotes = await Promise.all(
      ["NIFTY", "BANKNIFTY", "XNSE:RELIANCE", "XNSE:SBIN"].map((key) =>
        client.quote(key).then((quote) => `${key.replace("XNSE:", "")} ${quote.price}`),
      ),
    );
    lines.push(`Prices (${Date.now() - started} ms): ${quotes.join(", ")}`);
    const listed = await client.instruments();
    lines.push(
      `Listed: ${Object.keys(listed.shares).length} shares, ${Object.keys(listed.options).length} option contracts on ${Object.keys(listed.underlyings).length} underlyings.`,
    );
    await client.feedAddress();
    lines.push(
      "Tick feed: allowed.",
      "The paper account, the watcher and the option desk now take their prices from Upstox.",
    );
    return print(lines.join("\n"));
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    toErr(`${error.message}\n`);
    return 1;
  }
}

const line = (one: Outcome) =>
  `  ${one.tactic.padEnd(14)}${String(one.trades).padStart(6)}${(one.trades ? `${((one.won / one.trades) * 100).toFixed(0)}%` : "-").padStart(6)}${money(one.net).padStart(12)}${one.r.toFixed(2).padStart(7)}${(one.factor?.toFixed(2) ?? "-").padStart(7)}`;

export function testedText(tested: Tested): string {
  const head = `  ${"tactic".padEnd(14)}${"trades".padStart(6)}${"won".padStart(6)}${"net".padStart(12)}${"avg R".padStart(7)}${"factor".padStart(7)}${"a year".padStart(9)}${"fall".padStart(8)}${"Sharpe".padStart(8)}${"not luck".padStart(9)}${"1st half".padStart(11)}${"2nd half".padStart(11)}${"charges".padStart(11)}`;
  return [
    `INTRADAY TACTICS on one-minute candles: ${tested.shares.length} shares, ${tested.days.length} sessions (${tested.days[0]} to ${tested.days.at(-1)}).`,
    `Each tactic has ₹${LIMITS.capital.toLocaleString("en-IN")} of its own, risks ${LIMITS.risk * 100}% a trade, holds at most ${LIMITS.most} positions, and is flat by 15:20. After charges and ${LIMITS.slip * 100}% slippage a market order.`,
    "",
    head,
    ...tested.outcomes.map(
      (one) =>
        `${line(one)}${`${(one.yearly * 100).toFixed(1)}%`.padStart(9)}${`${(one.deepest * 100).toFixed(1)}%`.padStart(8)}${(one.luck?.sharpe.toFixed(2) ?? "-").padStart(8)}${(one.luck?.deflated == null ? "-" : `${(one.luck.deflated * 100).toFixed(0)}%`).padStart(9)}${money(one.halves[0]).padStart(11)}${money(one.halves[1]).padStart(11)}${money(-one.charges).padStart(11)}`,
    ),
    "",
    "How trades ended, and by side:",
    ...tested.outcomes.map(
      (one) =>
        `  ${one.tactic.padEnd(14)} stop ${one.byWhy.stop}, target ${one.byWhy.target}, day's end ${one.byWhy.time} | long ${one.long.trades} ${money(one.long.net)}, short ${one.short.trades} ${money(one.short.net)}`,
    ),
    "",
    "avg R: the mean trade as a multiple of what it risked. factor: rupees made for each lost. not luck: the chance the",
    "result is above what the best of this many worthless tactics would show. These are minutes, not ticks: within a",
    "minute the stop is taken to be met before the target. The shares are today's most traded, which flatters the past.",
  ].join("\n");
}

export async function intraday(words: readonly string[], paths: Paths): Promise<number> {
  const client = new Upstox({ home: paths.home });
  const desk = new IntradayDesk(client, paths.home);
  const action = words[0]?.toLowerCase() ?? "help";
  try {
    if (action === "help") return print(INTRADAY_HELP);
    if (action === "tactics")
      return print(TACTICS.map((one) => `${one.id}: ${one.name}\n  ${one.idea}`).join("\n\n"));
    if (!(await client.available())) {
      toErr(`This needs an Upstox access token: ${APP_NAME} upstox token\n`);
      return 1;
    }
    const count = numberOf(words, "shares", 40);
    if (action === "test")
      return print(testedText(await desk.test(count, numberOf(words, "months", 6), say)));
    if (action === "replay") {
      const day = words[1] ?? "";
      const played = await desk.replay(day);
      return print(
        [
          `REPLAY of ${played.day}: ${played.ticks} ticks of ${played.shares} shares.`,
          `  ${"tactic".padEnd(14)}${"trades".padStart(6)}${"won".padStart(6)}${"net".padStart(12)}${"avg R".padStart(7)}${"factor".padStart(7)}`,
          ...played.outcomes.map(line),
        ].join("\n"),
      );
    }
    if (action === "chart") {
      const given = words.slice(1).find((word) => !word.includes("=") && word.toLowerCase() !== "once");
      if (!given) {
        toErr(`Name what to draw: ${APP_NAME} intraday chart RELIANCE\n`);
        return EXIT_USAGE;
      }
      const name = given.toUpperCase();
      // A share by its symbol; an index or an option by its own name.
      const ours = (await client.keyOf(name)) ? name : `XNSE:${name}`;
      if (!(await client.keyOf(ours))) {
        toErr(`Upstox lists no ${given}.\n`);
        return 1;
      }
      const length = Math.max(1, Math.min(60, numberOf(words, "minutes", 5)));
      const screen = process.stdout.isTTY === true && !words.some((word) => word.toLowerCase() === "once");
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
        let minutes = await client.today(ours);
        let [read, price, close]: [number, number | undefined, number | undefined] = [
          Date.now(),
          undefined,
          undefined,
        ];
        let note = "";
        for (;;) {
          try {
            const quote = await client.quote(ours);
            price = quote.price;
            close = quote.close || undefined;
            note = "";
          } catch (error) {
            if (!(error instanceof DataError)) throw error;
            note = `The price of the moment could not be read (${error.message}).`;
          }
          const lines = candleChart({
            title: name,
            minutes,
            length,
            price,
            close,
            ...(note ? { note } : {}),
            rows: screen ? (process.stdout.rows ?? 40) : 30,
            columns: screen ? (process.stdout.columns ?? 160) : 150,
            colour: screen,
          });
          process.stdout.write(
            screen ? `\x1b[H${lines.join("\x1b[K\n")}\x1b[K\x1b[J` : `${lines.join("\n")}\n`,
          );
          if (!screen || stopped) break;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3000);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          if (stopped) break;
          // The candles are read again every quarter of a minute; the price between them every three seconds.
          if (Date.now() - read >= 15_000) {
            read = Date.now();
            minutes = await client.today(ours).catch((error) => {
              if (!(error instanceof DataError)) throw error;
              return minutes;
            });
          }
        }
      } finally {
        if (screen) process.stdout.write("\x1b[?25h\x1b[?1049l");
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
      return 0;
    }
    if (action === "watch") {
      const lower = words.slice(1).map((word) => word.toLowerCase());
      const day = lower.find((word) => /^\d{4}-\d{2}-\d{2}$/.test(word));
      const sort = (lower.map((word) => /^sort=(name|move|ticks)$/.exec(word)?.[1]).find(Boolean) ??
        "name") as Sort;
      // A screen needs a terminal: into a file or a pipe it is printed once, without colours.
      const screen = process.stdout.isTTY === true && !lower.includes("once");
      let stopped = false;
      let wake = () => {};
      const stop = () => {
        stopped = true;
        wake();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      // The other screen of the terminal, so that what was there before comes back; the cursor hidden.
      if (screen) process.stdout.write("\x1b[?1049h\x1b[?25l");
      try {
        await desk.watch({
          day,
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
            const lines = frame({
              ...view,
              now: Date.now(),
              rows: screen ? (process.stdout.rows ?? 50) : 200,
              columns: screen ? (process.stdout.columns ?? 160) : 400,
              colour: screen || view.following,
              sort,
            });
            process.stdout.write(
              screen || view.following
                ? `\x1b[H${lines.join("\x1b[K\n")}\x1b[K\x1b[J`
                : `${lines.join("\n")}\n`,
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
    if (action === "live") {
      let stopped = false;
      let wake = () => {};
      const stop = () => {
        stopped = true;
        wake();
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      try {
        const done = await desk.live({
          count,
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
          [
            `\nINTRADAY ${done.day}: ${done.ticks} ticks.`,
            `  ${"tactic".padEnd(14)}${"trades".padStart(6)}${"won".padStart(6)}${"net".padStart(12)}${"avg R".padStart(7)}${"factor".padStart(7)}`,
            ...done.outcomes.map(line),
            `The trades are in ${join(paths.home, "intraday", `${done.day}.json`)}.`,
          ].join("\n"),
        );
      } finally {
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
      }
    }
    toErr(`${INTRADAY_HELP}\n`);
    return EXIT_USAGE;
  } catch (error) {
    if (!(error instanceof DataError)) throw error;
    toErr(`${error.message}\n`);
    return 1;
  }
}
