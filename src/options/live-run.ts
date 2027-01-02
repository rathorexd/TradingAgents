// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The option tactics on Upstox's tick feed until the close, or on a day's recorded ticks again. The ticks of the
 * underlying and of the strikes around it are recorded, so that a day can be run through changed tactics later.
 */
import { createWriteStream, promises as fs, type WriteStream } from "node:fs";
import { join } from "node:path";
import { type Contract, contractKey, expiryDay, underlyingName } from "../contracts/option.js";
import { DataError } from "../data/errors.js";
import type { Upstox } from "../data/india/upstox.js";
import { UpstoxFeed } from "../data/india/upstox-feed.js";
import { type Kind, type LiveTrade, minuteOfDay, OptionLive, type OptionTactic } from "./live.js";
import { near } from "./screen.js";

const IST_MS = 5.5 * 3_600_000;
const dayOf = (t: number) => new Date(t + IST_MS).toISOString().slice(0, 10);
const CLOSE = 15 * 60 + 30;
/** One tick as recorded: when it was seen, "S" for the underlying or the strike and kind, price, bid, ask, implied volatility. */
type Recorded = [number, string, number, number | null, number | null, number | null];
type Header = { underlying: string; expiry: string; lot: number; strikes: number[] };
export type LiveDay = Header & { day: string; ticks: number; trades: LiveTrade[]; connections: number };

const fileOf = (home: string, underlying: string, day: string) =>
  join(home, "ticks", `options-${underlying}-${day}.jsonl`);

function feedLine(live: OptionLive, [now, what, price, bid, ask, iv]: Recorded) {
  if (what === "S") return live.spot(price, now);
  const [strike, kind] = what.split(" ");
  live.option(
    Number(strike),
    kind as Kind,
    { price, bid: bid ?? undefined, ask: ask ?? undefined, iv: iv ?? undefined },
    now,
  );
}

/** A recorded day through the tactics again. */
export async function replayOptions(options: {
  home: string;
  underlying: string;
  day: string;
  tactics?: readonly OptionTactic[];
  say: (line: string) => void;
}): Promise<LiveDay> {
  const underlying = underlyingName(options.underlying);
  const text = await fs.readFile(fileOf(options.home, underlying, options.day), "utf8").catch(() => "");
  const lines = text.split("\n").filter(Boolean);
  const header = lines.length ? (JSON.parse(lines[0] as string) as Header) : undefined;
  if (!header?.strikes)
    throw new DataError("no_data", `no option ticks of ${underlying} are recorded for ${options.day}`, {
      source: "Upstox",
    });
  const live = new OptionLive({
    strikes: header.strikes,
    lot: header.lot,
    say: options.say,
    ...(options.tactics ? { tactics: options.tactics } : {}),
  });
  let [ticks, last] = [0, 0];
  for (const line of lines.slice(1)) {
    let read: Recorded | { seed: { t: number; high: number; low: number; close: number }[] };
    try {
      read = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(read)) {
      live.market.seed(read.seed);
      continue;
    }
    ticks++;
    last = read[0];
    feedLine(live, read);
  }
  if (last) live.endDay(last);
  return { ...header, day: options.day, ticks, trades: live.trades, connections: 0 };
}

/** The tactics on the live feed until the close or `stopped`. */
export async function liveOptions(options: {
  home: string;
  upstox: Upstox;
  underlying: string;
  expiry?: string | undefined;
  /** Strikes followed each side of the price. */
  strikes: number;
  record: boolean;
  tactics?: readonly OptionTactic[];
  say: (line: string) => void;
  stopped: () => boolean;
  wait: (ms: number) => Promise<void>;
}): Promise<LiveDay> {
  const { upstox, say } = options;
  if (!(await upstox.available()))
    throw new DataError("unavailable", "the live option tactics need an Upstox access token", {
      source: "Upstox",
    });
  const underlying = underlyingName(options.underlying);
  const day = dayOf(Date.now());
  const listed = await upstox.instruments();
  const contracts = Object.entries(listed.options).flatMap(([id, { key, lot }]) => {
    const [name, expiry, strike, kind] = id.split(" ");
    return name === underlying && expiry && strike && kind
      ? [{ expiry, strike: Number(strike), kind: kind as Contract["kind"], key, lot }]
      : [];
  });
  const wanted = options.expiry ? expiryDay(options.expiry) : undefined;
  const expiry =
    wanted ??
    contracts
      .map((one) => one.expiry)
      .filter((one) => one >= day)
      .sort()[0];
  const mine = contracts.filter((one) => one.expiry === expiry);
  const spotKey = await upstox.keyOf(underlying);
  if (!expiry || !mine.length || !spotKey)
    throw new DataError("unsupported", `Upstox lists no options on ${underlying}`, { source: "Upstox" });
  const strikes = [...new Set(mine.map((one) => one.strike))].sort((a, b) => a - b);
  const lot = mine[0]?.lot ?? 1;
  const header: Header = { underlying, expiry, lot, strikes };
  const live = new OptionLive({
    strikes,
    lot,
    say,
    ...(options.tactics ? { tactics: options.tactics } : {}),
  });
  let writer: WriteStream | undefined;
  if (options.record) {
    await fs.mkdir(join(options.home, "ticks"), { recursive: true });
    const path = fileOf(options.home, underlying, day);
    const fresh = !(await fs.stat(path).catch(() => undefined))?.size;
    writer = createWriteStream(path, { flags: "a" });
    if (fresh) writer.write(`${JSON.stringify(header)}\n`);
  }
  // The session so far, for a start after the open.
  if (minuteOfDay(Date.now()) < CLOSE) {
    try {
      const seed = (await upstox.today(underlying))
        .filter((bar) => bar.t + 60_000 <= Date.now())
        .map(({ t, high, low, close }) => ({ t, high, low, close }));
      live.market.seed(seed);
      if (seed.length) writer?.write(`${JSON.stringify({ seed })}\n`);
    } catch (error) {
      if (!(error instanceof DataError)) throw error;
      say(`The session's minutes so far could not be read (${error.message}): the tactics start from now.`);
    }
  }
  const names = new Map<string, string>([[spotKey, "S"]]);
  const keyOf = new Map(
    mine.map((one) => [contractKey({ underlying, expiry, strike: one.strike, kind: one.kind }), one]),
  );
  const feed = new UpstoxFeed(() => upstox.feedAddress(), say);
  const seen = new Map<string, string>();
  let ticks = 0;
  feed.on((tick) => {
    const what = names.get(tick.key);
    if (!what || !tick.price) return;
    const mark = `${tick.price} ${tick.bid} ${tick.ask}`;
    if (seen.get(what) === mark) return;
    seen.set(what, mark);
    ticks++;
    const line: Recorded = [
      Date.now(),
      what,
      tick.price,
      tick.bid ?? null,
      tick.ask ?? null,
      tick.iv ?? null,
    ];
    writer?.write(`${JSON.stringify(line)}\n`);
    feedLine(live, line);
  });
  /** The strikes around the price are followed as it moves. */
  const follow = async () => {
    const spot =
      live.market.spot ||
      (await upstox.quote(underlying).then(
        (quote) => quote.price,
        () => 0,
      ));
    if (!spot) return;
    const fresh: string[] = [];
    for (const strike of near(strikes, spot, options.strikes * 2 + 1))
      for (const kind of ["CE", "PE"] as const) {
        const found = keyOf.get(contractKey({ underlying, expiry, strike, kind }));
        if (found && !names.has(found.key)) {
          names.set(found.key, `${strike} ${kind}`);
          fresh.push(found.key);
        }
      }
    if (fresh.length) feed.subscribe(fresh, "full");
  };
  feed.subscribe([spotKey], "full");
  try {
    await follow();
    await feed.start();
    say(
      `Watching ${underlying} and its ${expiry} options tick by tick with ${live.tactics.length} tactics, one lot of ${lot} each. Virtual money: nothing here reaches a broker.`,
    );
    let [told, followed] = [Date.now(), Date.now()];
    while (!options.stopped()) {
      await options.wait(1000);
      const now = Date.now();
      if (dayOf(now) !== day || minuteOfDay(now) >= CLOSE) break;
      if (now - followed >= 30_000) {
        followed = now;
        await follow();
      }
      if (now - told >= 5 * 60_000) {
        told = now;
        const closed = live.trades.reduce((sum, trade) => sum + trade.net, 0);
        say(
          `${new Date(now + IST_MS).toISOString().slice(11, 19)}  ${ticks} ticks (${feed.stats.connections} connection${feed.stats.connections === 1 ? "" : "s"}) | ${underlying} ${live.market.spot.toFixed(2)} | ${live.trades.length} closed ₹${closed.toFixed(0)} | ${live.open.size} open ₹${live.standing().toFixed(0)}${live.open.size ? ` (${[...live.open.keys()].join(", ")})` : ""}`,
        );
      }
    }
    live.endDay(Date.now());
  } finally {
    feed.stop();
    writer?.end();
  }
  const result: LiveDay = { ...header, day, ticks, trades: live.trades, connections: feed.stats.connections };
  await fs.mkdir(join(options.home, "options-live"), { recursive: true });
  await fs.writeFile(
    join(options.home, "options-live", `${day}-${underlying}.json`),
    JSON.stringify(result, null, 1),
  );
  return result;
}
