import { describe, expect, it } from "vitest";
import { formatDollars, MAX_MICROS, parseDollars } from "./money.js";

describe("parseDollars", () => {
  it.each([
    ["20", 20_000_000],
    ["20.5", 20_500_000],
    ["20.50", 20_500_000],
    ["0", 0],
    ["0.000001", 1],
    ["0.1", 100_000],
    ["1.234567", 1_234_567],
    ["007", 7_000_000],
    ["1000000000", MAX_MICROS],
  ])("reads %s exactly", (text, micros) => {
    expect(parseDollars(text)).toBe(micros);
  });

  it("does not go through a float: 0.1 and 0.2 are exact, and so is their sum", () => {
    expect((parseDollars("0.1") ?? 0) + (parseDollars("0.2") ?? 0)).toBe(parseDollars("0.3"));
  });

  it.each([
    "",
    " 20",
    "20 ",
    "-5",
    "+5",
    "1e3",
    "1,000",
    "$20",
    "20$",
    "20.",
    ".5",
    "20.1234567",
    "0x10",
    "NaN",
    "Infinity",
    "20\n",
    "１２",
    "1000000000.000001",
    "10000000000",
    "99999999999",
  ])("refuses %j", (text) => {
    expect(parseDollars(text)).toBeUndefined();
  });
});

describe("formatDollars", () => {
  it.each([
    [0, "$0.00"],
    [1, "$0.000001"],
    [20_000_000, "$20.00"],
    [20_500_000, "$20.50"],
    [20_050_000, "$20.05"],
    [123_456, "$0.123456"],
    [1_000_000_000, "$1,000.00"],
    [MAX_MICROS, "$1,000,000,000.00"],
    [1_234_567_890_123, "$1,234,567.890123"],
  ])("writes %i as %s", (micros, text) => {
    expect(formatDollars(micros)).toBe(text);
  });

  it("reads back what it writes", () => {
    for (const micros of [0, 1, 999_999, 1_000_000, 2_000_000, 12_345_678, MAX_MICROS]) {
      expect(parseDollars(formatDollars(micros).replace(/[$,]/g, ""))).toBe(micros);
    }
  });
});
