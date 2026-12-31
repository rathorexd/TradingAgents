// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The intraday desk: tests the tactics on past one-minute candles, runs them on the live tick feed with virtual
 * money (an account of its own, apart from the paper account), records the ticks, and replays a recorded day.
 */
import { createWriteStream, promises as fs, type WriteStream } from "node:fs";
import { join } from "node:path";
import { DataError } from "../data/errors.js";
import type { Minute, Upstox } from "../data/india/upstox.js";
import { UpstoxFeed } from "../data/india/upstox-feed.js";
import { type Luck, luckOf } from "../swing/walk.js";
import { Book, type Outcome, outcomeOf, type Trade, testTactics } from "./book.js";
import { Tape } from "./screen.js";
import { minuteOf, OPEN, TACTICS, type Tactic } from "./tactics.js";

const IST_MS = 5.5 * 3_600_000;
const DAY_MS = 86_400_000;
const dayOf = (t: number) => new Date(t + IST_MS).toISOString().slice(0, 10);
const CLOSE = 15 * 60 + 30;

export type Tested = {
  shares: string[];
  days: string[];
  outcomes: (Outcome & { luck: Luck | null; halves: [number, number] })[];
  trades: Trade[];
};
/** A tick as it is recorded: when, which share, price, size, bid, ask, the day's volume. */
type Recorded = [number, string, number, number, number | null, number | null, number | null];
/** What the live screen is drawn from: the tape of last prices, the tactics' accounts and what they have said. */
export type Watching = {
  day: string;
  tape: Tape;
  books: readonly Book[];
  closes: ReadonlyMap<string, number>;
  events: readonly string[];
  following: boolean;
};

/** Builds minutes out of ticks and hands both to every tactic's account. */
export class TickDriver {
  readonly books: Book[];
  private readonly open = new Map<string, Minute & { from: number | undefined; last: number | undefined }>();
  private day = "";

  constructor(tactics: readonly Tactic[], say: (line: string) => void = () => {}) {
    this.books = tactics.map((tactic) => new Book(tactic, say));
  }
  /** Minutes already over when the driver starts mid-session, so the tactics know the day so far. */
  seed(symbol: string, bars: readonly Minute[]) {
    for (const book of this.books) for (const bar of bars) book.bar(symbol, bar);
  }
  startDay(day: string, closes: ReadonlyMap<string, number>) {
    this.day = day;
    this.open.clear();
    for (const book of this.books) book.startDay(closes);
  }
  tick(
    symbol: string,
    tick: {
      price: number;
      at: number;
      bid?: number | undefined;
      ask?: number | undefined;
      volume?: number | undefined;
    },
  ) {
    const minute = minuteOf(tick.at);
    if (dayOf(tick.at) !== this.day || minute < OPEN || minute >= CLOSE) return;
    const start = Math.floor(tick.at / 60_000) * 60_000;
    let bar = this.open.get(symbol);
    if (bar && bar.t < start) {
      this.close(symbol, bar);
      bar = undefined;
    }
    if (!bar) {
      bar = {
        t: start,
        open: tick.price,
        high: tick.price,
        low: tick.price,
        close: tick.price,
        volume: 0,
        from: this.volumes.get(symbol) ?? tick.volume,
        last: tick.volume,
      };
      this.open.set(symbol, bar);
    }
    bar.high = Math.max(bar.high, tick.price);
    bar.low = Math.min(bar.low, tick.price);
    bar.close = tick.price;
    if (tick.volume !== undefined) bar.last = tick.volume;
    for (const book of this.books)
      book.price(symbol, {
        price: tick.price,
        t: tick.at,
        traded: true,
        bid: tick.bid || undefined,
        ask: tick.ask || undefined,
      });
  }
  private readonly volumes = new Map<string, number>();
  private close(symbol: string, bar: Minute & { from: number | undefined; last: number | undefined }) {
    this.open.delete(symbol);
    if (bar.last !== undefined) this.volumes.set(symbol, bar.last);
    const volume = bar.from !== undefined && bar.last !== undefined ? Math.max(0, bar.last - bar.from) : 0;
    const { t, open, high, low, close } = bar;
    for (const book of this.books) book.bar(symbol, { t, open, high, low, close, volume });
  }
  /** Minutes that ended before `now` are completed though no later tick has come. */
  flush(now: number) {
    for (const [symbol, bar] of this.open) if (bar.t + 60_000 <= now) this.close(symbol, bar);
  }
  endDay() {
    this.flush(Number.POSITIVE_INFINITY);
    for (const book of this.books) book.endDay();
  }
  trades(): Trade[] {
    return this.books.flatMap((book) => book.trades);
  }
}

export class IntradayDesk {
  constructor(
    private readonly upstox: Upstox,
    private readonly home: string,
  ) {}

  /** The `count` shares with options that traded the most rupees a day over the last month. */
  async liquid(count: number, say: (line: string) => void = () => {}): Promise<string[]> {
    const today = dayOf(Date.now());
    const file = join(this.home, "cache", "upstox", "liquid.json");
    const kept = await fs.readFile(file, "utf8").then(
      (text) => JSON.parse(text) as { day: string; ranked: string[] },
      () => undefined,
    );
    if (kept?.day === today && kept.ranked.length >= count) return kept.ranked.slice(0, count);
    const symbols = await this.upstox.optionable();
    say(`Ranking ${symbols.length} shares with options by what they trade a day...`);
    const from = dayOf(Date.now() - 45 * DAY_MS);
    const turnover: [string, number][] = [];
    for (const symbol of symbols) {
      try {
        const days = (await this.upstox.days(`XNSE:${symbol}`, from, today)).slice(-20);
        if (days.length >= 10)
          turnover.push([symbol, days.reduce((sum, one) => sum + one.close * one.volume, 0) / days.length]);
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
      }
    }
    const ranked = turnover.sort((a, b) => b[1] - a[1]).map(([symbol]) => symbol);
    if (ranked.length < count)
      throw new DataError("unavailable", `only ${ranked.length} shares could be ranked`, {
        source: "Upstox",
      });
    await fs.mkdir(join(this.home, "cache", "upstox"), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ day: today, ranked }));
    return ranked.slice(0, count);
  }

  /** Every tactic on the last `months` of one-minute candles of the `count` most traded shares. */
  async test(count: number, months: number, say: (line: string) => void = () => {}): Promise<Tested> {
    const shares = await this.liquid(count, say);
    const to = dayOf(Date.now());
    const from = dayOf(Date.now() - Math.round(months * 30.5) * DAY_MS);
    const minutes = new Map<string, Minute[]>();
    let done = 0;
    for (const symbol of shares) {
      try {
        minutes.set(symbol, await this.upstox.minutes(`XNSE:${symbol}`, from, to));
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        say(`  ${symbol}: left out (${error.message})`);
      }
      if (++done % 10 === 0) say(`  minutes read for ${done} of ${shares.length} shares`);
    }
    const { days, outcomes, trades } = testTactics(TACTICS, minutes);
    const ratios = outcomes.map((one) => luckOf(one.curve)?.sharpe ?? 0);
    const half = days[Math.floor(days.length / 2)] ?? "";
    return {
      shares: [...minutes.keys()],
      days,
      trades,
      outcomes: outcomes.map((one) => {
        const mine = trades.filter((trade) => trade.tactic === one.tactic && dayOf(trade.left.t) !== days[0]);
        const sum = (list: Trade[]) => list.reduce((total, trade) => total + trade.net, 0);
        return {
          ...one,
          luck: luckOf(one.curve, ratios),
          halves: [
            sum(mine.filter((trade) => dayOf(trade.left.t) < half)),
            sum(mine.filter((trade) => dayOf(trade.left.t) >= half)),
          ],
        };
      }),
    };
  }

  /**
   * The tactics on the live tick feed until the close or `until` says stop: every trade is virtual and told as
   * it happens. With `record`, every tick is also written to `<home>/ticks/<day>.jsonl` for replaying later.
   */
  async live(options: {
    count: number;
    record: boolean;
    tactics?: readonly Tactic[];
    say: (line: string) => void;
    stopped: () => boolean;
    wait: (ms: number) => Promise<void>;
  }): Promise<{ day: string; outcomes: Outcome[]; ticks: number }> {
    const { say } = options;
    // Started after the close or before the open: wait for five minutes before the next 09:15.
    const opens = (now: number) => {
      const today = Date.parse(`${dayOf(now)}T03:40:00Z`);
      return minuteOf(now) >= CLOSE ? today + DAY_MS : today;
    };
    const from = opens(Date.now());
    if (Date.now() < from) {
      say(
        `The market is closed: waiting until ${new Date(from + IST_MS).toISOString().slice(0, 16).replace("T", " ")} India time.`,
      );
      while (Date.now() < from && !options.stopped()) await options.wait(Math.min(60_000, from - Date.now()));
      if (options.stopped()) return { day: dayOf(Date.now()), ticks: 0, outcomes: [] };
    }
    const shares = await this.liquid(options.count, say);
    const keys = new Map<string, string>();
    for (const symbol of shares) {
      const key = await this.upstox.keyOf(`XNSE:${symbol}`);
      if (key) keys.set(key, symbol);
    }
    const day = dayOf(Date.now());
    const driver = new TickDriver(options.tactics ?? TACTICS, say);
    const feed = new UpstoxFeed(() => this.upstox.feedAddress(), say);
    let writer: WriteStream | undefined;
    if (options.record) {
      await fs.mkdir(join(this.home, "ticks"), { recursive: true });
      writer = createWriteStream(join(this.home, "ticks", `${day}.jsonl`), { flags: "a" });
    }
    // Yesterday's closes come with the first prices; the day starts once they are in.
    const closes = new Map<string, number>();
    let started = false;
    const seen = new Map<string, string>();
    let ticks = 0;
    feed.on((tick) => {
      const symbol = keys.get(tick.key);
      if (!symbol) return;
      if (!started) {
        if (tick.close) closes.set(symbol, tick.close);
        return;
      }
      // The feed repeats a trade when only the book around it changed: what is the same is not a new tick.
      const mark = `${tick.at} ${tick.price} ${tick.bid} ${tick.ask}`;
      if (seen.get(symbol) === mark) return;
      seen.set(symbol, mark);
      ticks++;
      const line: Recorded = [
        tick.at,
        symbol,
        tick.price,
        tick.size,
        tick.bid ?? null,
        tick.ask ?? null,
        tick.volume ?? null,
      ];
      writer?.write(`${JSON.stringify(line)}\n`);
      driver.tick(symbol, tick);
    });
    feed.subscribe([...keys.keys()], "full");
    await feed.start();
    await options.wait(3000);
    driver.startDay(day, closes);
    // Started after the open: the day's minutes so far, so that ranges and averages are whole.
    if (minuteOf(Date.now()) > OPEN + 1 && minuteOf(Date.now()) < CLOSE) {
      say("The session is under way: reading its minutes so far...");
      for (const symbol of shares) {
        try {
          const bars = (await this.upstox.today(`XNSE:${symbol}`)).filter(
            (bar) => bar.t + 60_000 <= Date.now() - 60_000,
          );
          driver.seed(symbol, bars);
        } catch (error) {
          if (!(error instanceof DataError)) throw error;
        }
      }
    }
    started = true;
    say(
      `Watching ${keys.size} shares tick by tick with ${driver.books.length} tactics; yesterday's close known for ${closes.size}. Virtual money: nothing here reaches a broker.`,
    );
    let told = Date.now();
    while (!options.stopped()) {
      await options.wait(1000);
      driver.flush(Date.now() - 1500);
      const minute = minuteOf(Date.now());
      if (dayOf(Date.now()) !== day || minute >= CLOSE + 1) break;
      if (Date.now() - told >= 5 * 60_000) {
        told = Date.now();
        const lines = driver.books.map((book) => {
          const mine = book.trades;
          return `${book.tactic.id} ${mine.length} closed ₹${mine.reduce((sum, one) => sum + one.net, 0).toFixed(0)}, ${book.positions.size} open`;
        });
        say(
          `${ticks} ticks so far (${feed.stats.connections} connection${feed.stats.connections === 1 ? "" : "s"}) | ${lines.join(" | ")}`,
        );
      }
    }
    driver.endDay();
    feed.stop();
    await new Promise<void>((resolve) => (writer ? writer.end(resolve) : resolve()));
    const trades = driver.trades();
    await fs.mkdir(join(this.home, "intraday"), { recursive: true });
    await fs.writeFile(
      join(this.home, "intraday", `${day}.json`),
      JSON.stringify({ day, shares, ticks, trades }, null, 1),
    );
    return { day, ticks, outcomes: driver.books.map((book) => outcomeOf(book.tactic, book.trades, [day])) };
  }

  /** The close of each share on the session before ${"`"}day${"`"}, kept so that a second look does not ask again. */
  private async closesBefore(day: string, shares: readonly string[]): Promise<Map<string, number>> {
    const file = join(this.home, "cache", "upstox", `closes-${day}.json`);
    const kept = await fs.readFile(file, "utf8").then(
      (text) => new Map(Object.entries(JSON.parse(text) as Record<string, number>)),
      () => new Map<string, number>(),
    );
    const before = dayOf(Date.parse(`${day}T06:00:00Z`) - 7 * DAY_MS);
    let added = false;
    for (const symbol of shares) {
      if (kept.has(symbol)) continue;
      const days = await this.upstox.days(`XNSE:${symbol}`, before, day).catch(() => []);
      const last = days.filter((one) => one.day < day).at(-1);
      if (!last) continue;
      kept.set(symbol, last.close);
      added = true;
    }
    if (added) {
      await fs.mkdir(join(this.home, "cache", "upstox"), { recursive: true });
      await fs.writeFile(file, JSON.stringify(Object.fromEntries(kept)));
    }
    return kept;
  }

  /**
   * The session as a screen: reads the ticks that ${"`"}live${"`"} records, from the day's first, puts them through the
   * tactics again so that what they hold is known, and then follows the file as it grows. It opens no connection
   * of its own, so it can be started and left at any time without touching the session.
   */
  async watch(options: {
    day?: string | undefined;
    /** Draw once and return, in place of following. */
    once: boolean;
    draw: (view: Watching) => void;
    stopped: () => boolean;
    wait: (ms: number) => Promise<void>;
  }): Promise<void> {
    const day = options.day ?? dayOf(Date.now());
    const handle = await fs.open(join(this.home, "ticks", `${day}.jsonl`), "r").catch(() => {
      throw new DataError(
        "no_data",
        `no ticks are recorded for ${day}: start "intraday live" first, in another window`,
        { source: "Upstox" },
      );
    });
    try {
      let position = 0;
      let rest = "";
      const decoder = new TextDecoder();
      const buffer = Buffer.alloc(1 << 20);
      /** The whole lines written since the last look. */
      const more = async (): Promise<Recorded[]> => {
        const rows: Recorded[] = [];
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          if (!bytesRead) break;
          position += bytesRead;
          const lines = (rest + decoder.decode(buffer.subarray(0, bytesRead), { stream: true })).split("\n");
          rest = lines.pop() ?? "";
          for (const line of lines) if (line) rows.push(JSON.parse(line) as Recorded);
        }
        return rows;
      };
      const events: string[] = [];
      let at = 0;
      const driver = new TickDriver(TACTICS, (line) => {
        events.push(`${new Date(at + IST_MS).toISOString().slice(11, 19)}  ${line}`);
        if (events.length > 60) events.splice(0, events.length - 60);
      });
      const tape = new Tape();
      const take = (rows: readonly Recorded[]) => {
        for (const [when, symbol, price, size, bid, ask, volume] of rows) {
          at = when;
          const tick = {
            price,
            at: when,
            bid: bid ?? undefined,
            ask: ask ?? undefined,
            volume: volume ?? undefined,
          };
          driver.flush(when - 1500);
          driver.tick(symbol, tick);
          tape.add({ symbol, size, ...tick }, Date.now());
        }
      };
      const first = await more();
      const closes = await this.closesBefore(day, [...new Set(first.map((row) => row[1]))]);
      driver.startDay(day, closes);
      take(first);
      const view = (following: boolean): Watching => ({
        day,
        tape,
        books: driver.books,
        closes,
        events,
        following,
      });
      if (options.once || day !== dayOf(Date.now())) {
        options.draw(view(false));
        return;
      }
      while (!options.stopped()) {
        take(await more());
        // A minute that is over is closed by the clock too, as the session does, when the file is up to date.
        if (Date.now() - tape.latest < 60_000) driver.flush(Date.now() - 1500);
        options.draw(view(true));
        await options.wait(250);
      }
    } finally {
      await handle.close();
    }
  }

  /** A recorded day's ticks through the tactics again, as they came. */
  async replay(
    day: string,
  ): Promise<{ day: string; ticks: number; shares: number; outcomes: Outcome[]; trades: Trade[] }> {
    const text = await fs.readFile(join(this.home, "ticks", `${day}.jsonl`), "utf8").catch(() => {
      throw new DataError("no_data", `no ticks were recorded on ${day}`, { source: "Upstox" });
    });
    const driver = new TickDriver(TACTICS);
    const rows = text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Recorded);
    const shares = [...new Set(rows.map((row) => row[1]))];
    const closes = await this.closesBefore(day, shares);
    driver.startDay(day, closes);
    for (const [at, symbol, price, , bid, ask, volume] of rows.sort((a, b) => a[0] - b[0])) {
      driver.flush(at - 1500);
      driver.tick(symbol, {
        price,
        at,
        bid: bid ?? undefined,
        ask: ask ?? undefined,
        volume: volume ?? undefined,
      });
    }
    driver.endDay();
    return {
      day,
      ticks: rows.length,
      shares: shares.length,
      trades: driver.trades(),
      outcomes: driver.books.map((book) => outcomeOf(book.tactic, book.trades, [day])),
    };
  }
}
