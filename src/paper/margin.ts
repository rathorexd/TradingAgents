// SPDX-License-Identifier: Apache-2.0
/**
 * What option positions can cost at worst. A broker's margin is a model of a bad day; here it is the whole loss
 * possible at expiry, set aside in cash, and a position without a limit to its loss is not allowed at all.
 */
import { boundsOf, type Leg } from "../compute/options.js";
import { type Contract, contractOf } from "../contracts/option.js";

type Held = { key: string; quantity: number };
type Option = Held & { contract: Contract };

const optionsIn = (held: Iterable<Held>): Option[] =>
  [...held].flatMap((one) => {
    const contract = contractOf(one.key);
    return contract && one.quantity ? [{ ...one, contract }] : [];
  });
const legsOf = (options: readonly Option[]): Leg[] =>
  options.map(({ contract, quantity }) => ({ kind: contract.kind, strike: contract.strike, quantity }));

function byUnderlying(options: readonly Option[]): Option[][] {
  const groups = new Map<string, Option[]>();
  for (const one of options)
    groups.set(one.contract.underlying, [...(groups.get(one.contract.underlying) ?? []), one]);
  return [...groups.values()];
}

/** The cash the options written may take at worst; infinite when one is not covered. */
export function marginOf(held: Iterable<Held>): number {
  return byUnderlying(optionsIn(held)).reduce((sum, options) => {
    const written = new Set(options.filter((one) => one.quantity < 0).map((one) => one.contract.expiry));
    // At each expiry of a written option, only what is still alive then covers it.
    const needs = [...written].map((expiry) =>
      Math.max(0, -boundsOf(legsOf(options.filter((one) => one.contract.expiry >= expiry))).least),
    );
    return sum + Math.max(0, ...needs);
  }, 0);
}

/** The most the options can still lose from what they are worth at `price` a unit. */
export function optionRiskOf(held: Iterable<Held>, price: (key: string) => number): number {
  return byUnderlying(optionsIn(held)).reduce((sum, options) => {
    const worth = options.reduce((total, one) => total + one.quantity * price(one.key), 0);
    const long = options.every((one) => one.quantity > 0);
    return sum + Math.max(0, worth + (long ? 0 : marginOf(options)));
  }, 0);
}
