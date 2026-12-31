// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * What the options screen is fed from: the paper account's file, read and never written, and a connection of its
 * own to Upstox's tick feed for the legs held, what they are written on, and one underlying's chain.
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import {
  type Contract,
  contractKey,
  contractOf,
  expiryDay,
  isOption,
  underlyingName,
} from "../contracts/option.js";
import { DataError } from "../data/errors.js";
import type { Upstox } from "../data/india/upstox.js";
import { UpstoxFeed } from "../data/india/upstox-feed.js";
import { accountOf, type Event } from "../paper/book.js";
import { managedOf } from "./desk.js";
import { type ChainOf, type HeldGroup, near, OptionTape } from "./screen.js";

const IST_MS = 5.5 * 3_600_000;
/** The account is read again, and the chain's strikes followed to the price, this often. */
const LOOK_MS = 10_000;
/** Strikes subscribed beyond those shown, so that a move of the price finds its strikes already priced. */
const SPARE = 12;

/** The paper account's options by underlying and expiry, from its file as it stands. */
export async function heldOptions(home: string): Promise<HeldGroup[]> {
  const text = await fs.readFile(join(home, "paper", "account.jsonl"), "utf8").catch(() => "");
  const events = text.split("\n").flatMap((line) => {
    // The watcher may be in the middle of writing the last line.
    try {
      return line ? [JSON.parse(line) as Event] : [];
    } catch {
      return [];
    }
  });
  const groups = new Map<string, HeldGroup>();
  for (const { key, quantity, average } of accountOf(events)?.positions.values() ?? []) {
    const contract = isOption(key) ? contractOf(key) : undefined;
    if (!contract || !quantity) continue;
    const id = `${contract.underlying} ${contract.expiry}`;
    const group = groups.get(id) ?? {
      underlying: contract.underlying,
      expiry: contract.expiry,
      legs: [],
      target: null,
      stop: null,
    };
    group.legs.push({ key: contractKey(contract), contract, quantity, average });
    groups.set(id, group);
  }
  for (const group of groups.values()) {
    group.legs.sort((a, b) => a.contract.strike - b.contract.strike);
    // Priced at what was paid, the levels alone are of use: where the watcher closes the position.
    const [managed] = managedOf({
      holdings: group.legs.map((leg) => ({ ...leg, price: leg.average })),
    });
    if (managed) Object.assign(group, { target: managed.target, stop: managed.stop });
  }
  return [...groups.values()].sort(
    (a, b) => a.underlying.localeCompare(b.underlying) || a.expiry.localeCompare(b.expiry),
  );
}

export type OptionsWatched = {
  tape: OptionTape;
  groups: readonly HeldGroup[];
  chain: ChainOf | null;
  connections: number;
  following: boolean;
};

/**
 * The options screen until ${"`"}stopped${"`"}: ${"`"}draw${"`"} is given the state four times a second. ${"`"}underlying${"`"} is whose
 * chain is shown (none when undefined), for ${"`"}expiry${"`"} or the nearest one.
 */
export async function watchOptions(options: {
  home: string;
  upstox: Upstox;
  underlying?: string | undefined;
  expiry?: string | undefined;
  strikes: number;
  once: boolean;
  draw: (view: OptionsWatched) => void;
  stopped: () => boolean;
  wait: (ms: number) => Promise<void>;
}): Promise<void> {
  const { upstox } = options;
  if (!(await upstox.available()))
    throw new DataError("unavailable", "the options screen needs an Upstox access token", {
      source: "Upstox",
    });
  const listed = await upstox.instruments();
  let chain: (ChainOf & { keys: Map<string, string> }) | null = null;
  if (options.underlying) {
    const underlying = underlyingName(options.underlying);
    const today = new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
    const contracts = Object.entries(listed.options).flatMap(([id, { key }]) => {
      const [name, expiry, strike, kind] = id.split(" ");
      return name === underlying && expiry && strike && kind
        ? [{ expiry, strike: Number(strike), kind: kind as Contract["kind"], key }]
        : [];
    });
    const wanted = options.expiry ? expiryDay(options.expiry) : undefined;
    const expiry =
      wanted ??
      contracts
        .map((one) => one.expiry)
        .filter((day) => day >= today)
        .sort()[0];
    const mine = contracts.filter((one) => one.expiry === expiry);
    if (!expiry || !mine.length)
      throw new DataError(
        "unsupported",
        `Upstox lists no options on ${underlying}${options.expiry ? ` for ${options.expiry}` : ""}`,
        { source: "Upstox" },
      );
    chain = {
      underlying,
      expiry,
      strikes: [...new Set(mine.map((one) => one.strike))].sort((a, b) => a - b),
      // Upstox's key of each contract, by our own.
      keys: new Map(
        mine.map((one) => [contractKey({ underlying, expiry, strike: one.strike, kind: one.kind }), one.key]),
      ),
    };
  }
  const tape = new OptionTape();
  /** Our name of each of Upstox's keys subscribed to. */
  const names = new Map<string, string>();
  const feed = new UpstoxFeed(() => upstox.feedAddress());
  feed.on((tick) => {
    const name = names.get(tick.key);
    if (name) tape.add(name, tick, Date.now());
  });
  let groups: HeldGroup[] = [];
  const look = async () => {
    groups = await heldOptions(options.home);
    const fresh: [string, string | undefined][] = [];
    for (const group of groups) {
      fresh.push([group.underlying, await upstox.keyOf(group.underlying)]);
      for (const leg of group.legs) fresh.push([leg.key, await upstox.keyOf(leg.key)]);
    }
    if (chain) {
      fresh.push([chain.underlying, await upstox.keyOf(chain.underlying)]);
      const spot =
        tape.marks.get(chain.underlying)?.price ||
        (await upstox.quote(chain.underlying).then(
          (quote) => quote.price,
          () => 0,
        ));
      if (spot)
        for (const strike of near(chain.strikes, spot, options.strikes + SPARE))
          for (const kind of ["CE", "PE"] as const) {
            const key = contractKey({ underlying: chain.underlying, expiry: chain.expiry, strike, kind });
            fresh.push([key, chain.keys.get(key)]);
          }
    }
    const keys = fresh.filter(([, key]) => key && !names.has(key)) as [string, string][];
    for (const [name, key] of keys) names.set(key, name);
    if (keys.length)
      feed.subscribe(
        keys.map(([, key]) => key),
        "full",
      );
  };
  try {
    await look();
    await feed.start();
    const view = (following: boolean): OptionsWatched => ({
      tape,
      groups,
      chain,
      connections: feed.stats.connections,
      following,
    });
    if (options.once) {
      // The first prices of everything asked for come within a moment of the connection.
      await options.wait(3000);
      options.draw(view(false));
      return;
    }
    let looked = Date.now();
    while (!options.stopped()) {
      if (Date.now() - looked >= LOOK_MS) {
        looked = Date.now();
        await look();
      }
      options.draw(view(true));
      await options.wait(250);
    }
  } finally {
    feed.stop();
  }
}
