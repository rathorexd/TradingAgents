// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/** The user's own list: shares to trade beside an index's, and shares never to buy. */
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";

export type Stocks = { added: string[]; blocked: string[] };
const FILE = join("paper", "stocks.json");

export async function readStocks(home: string): Promise<Stocks> {
  try {
    const read = JSON.parse(await fs.readFile(join(home, FILE), "utf8")) as Partial<Stocks>;
    const list = (value: unknown) =>
      Array.isArray(value) ? value.filter((one) => typeof one === "string") : [];
    return { added: list(read.added), blocked: list(read.blocked) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError)
      return { added: [], blocked: [] };
    throw error;
  }
}

/** The list after `change`, written down. */
export async function changeStocks(home: string, change: (stocks: Stocks) => void): Promise<Stocks> {
  const stocks = await readStocks(home);
  change(stocks);
  const tidy = { added: [...new Set(stocks.added)].sort(), blocked: [...new Set(stocks.blocked)].sort() };
  const path = join(home, FILE);
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await fs.writeFile(`${path}.new`, JSON.stringify(tidy, null, 2), { mode: 0o600 });
  await fs.rename(`${path}.new`, path);
  return tidy;
}

export const stocksText = ({ added, blocked }: Stocks) =>
  [
    `Added to the lists the rules trade: ${added.join(", ") || "none"}`,
    `Never bought: ${blocked.join(", ") || "none"}`,
  ].join("\n");
