/**
 * Dollars as a person writes them, and millionths of a dollar as the ledger keeps them (ADR 0039,
 * decision 8). No float is involved at any point: a float cannot hold 0.1 exactly, and a limit that
 * is a hair off is a limit that was not the one asked for.
 */

/** The most a limit may be, in millionths: a billion dollars. Far above any real limit; a typo is not. */
export const MAX_MICROS = 1_000_000_000 * 1_000_000;

// Whole dollars, then up to six decimals (a millionth is the smallest amount there is). No sign, no
// exponent, no thousands separator and no currency symbol: each is a way to read a different
// number from the one meant.
const DOLLARS = /^(\d{1,10})(?:\.(\d{1,6}))?$/;

/** Millionths of a dollar for a written amount, or `undefined` if it is not an amount. */
export function parseDollars(text: string): number | undefined {
  const match = DOLLARS.exec(text);
  if (match === null) return undefined;
  const whole = match[1] ?? "";
  const fraction = (match[2] ?? "").padEnd(6, "0");
  const micros = BigInt(whole) * 1_000_000n + BigInt(fraction);
  return micros > BigInt(MAX_MICROS) ? undefined : Number(micros);
}

/** An amount of millionths as dollars, with at least two decimals and no more than it needs. */
export function formatDollars(micros: number): string {
  const whole = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000)
    .padStart(6, "0")
    .replace(/0+$/, "")
    .padEnd(2, "0");
  return `$${String(whole).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction}`;
}
