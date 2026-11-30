import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Pool } from "@codemugs/storage";
import { describe, expect, it } from "vitest";
import { readModelUsage } from "./usage.js";

/** A stand-in for a pool that records what is sent, so that no database is needed. */
function recording(rows: unknown[]) {
  const statements: string[] = [];
  const client = Object.assign(new EventEmitter(), {
    query(text: string): Promise<unknown> {
      statements.push(text);
      return Promise.resolve(/^\s*WITH month/.test(text) ? { rows } : { rows: [] });
    },
    release(): void {},
  });
  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  return { pool, statements };
}

describe("reading usage, without a database", () => {
  it("is one read-only transaction that writes nothing", async () => {
    const { pool, statements } = recording([
      {
        period: "2026-11-01",
        limits: null,
        spent: "0",
        held: "0",
        models: [],
      },
    ]);
    await readModelUsage(pool, randomUUID());
    expect(statements.filter((text) => text.startsWith("BEGIN"))).toEqual(["BEGIN READ ONLY"]);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(
      statements.some((text) =>
        /^\s*(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|DROP|ALTER)\b/i.test(text),
      ),
    ).toBe(false);
  });

  it("gives up, and shows nothing, if the statement answers with no row", async () => {
    const { pool } = recording([]);
    await expect(readModelUsage(pool, randomUUID())).rejects.toThrow(
      "the usage read returned no row",
    );
  });

  it("turns what the database says as text into exact numbers", async () => {
    const { pool } = recording([
      {
        period: "2026-11-01",
        limits: { monthly: "5000000", task: "1000000" },
        spent: "1500000",
        held: "250000",
        models: [
          {
            provider: "groq",
            model: "m",
            attempts: "3",
            failed: "1",
            input_tokens: "300",
            output_tokens: "60",
            charged: "1250000",
          },
        ],
      },
    ]);
    expect(await readModelUsage(pool, randomUUID())).toEqual({
      period: "2026-11-01",
      limits: { monthlyMicros: 5_000_000, taskMicros: 1_000_000 },
      spentMicros: 1_500_000,
      heldMicros: 250_000,
      remainingMicros: 3_500_000,
      models: [
        {
          provider: "groq",
          model: "m",
          attempts: 3,
          failed: 1,
          inputTokens: 300,
          outputTokens: 60,
          chargedMicros: 1_250_000,
        },
      ],
    });
  });

  it("never shows less than nothing as left, and refuses an amount it cannot hold exactly", async () => {
    const over = recording([
      {
        period: "2026-11-01",
        limits: { monthly: "100", task: null },
        spent: "900",
        held: "0",
        models: [],
      },
    ]);
    expect((await readModelUsage(over.pool, randomUUID())).remainingMicros).toBe(0);

    const huge = recording([
      {
        period: "2026-11-01",
        limits: null,
        spent: "9007199254740993",
        held: "0",
        models: [],
      },
    ]);
    await expect(readModelUsage(huge.pool, randomUUID())).rejects.toThrow(RangeError);
  });
});
