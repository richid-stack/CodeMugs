import { z } from "zod";

export type Fetch = typeof fetch;

/** What the package needs of the network, so that a test can give it a stand-in. */
export interface Net {
  readonly fetch: Fetch;
  readonly sleep: (milliseconds: number) => Promise<void>;
}

/** Where the data is read from. Fixed here: nothing that is read from the data or from a caller chooses a host. */
export const SOURCE = {
  datasetsServer: "https://datasets-server.huggingface.co",
  hub: "https://huggingface.co",
  dataset: "SWE-bench/SWE-bench_Multilingual",
} as const;

export const SOURCE_LIMITS = {
  pageSize: 100,
  maxRows: 1_000,
  maxBytes: 25_000_000,
  timeoutMs: 30_000,
  attempts: 3,
  retryDelayMs: 1_000,
} as const;

export const SOURCE_ERROR_CODES = [
  "network",
  "http_error",
  "bad_json",
  "bad_shape",
  "too_large",
  "too_many_rows",
  "short_page",
  "no_test_split",
] as const;
export type SourceErrorCode = (typeof SOURCE_ERROR_CODES)[number];

/** A short code and, for an answer that was not 200, its status. Never what the other side said. */
export class SourceError extends Error {
  readonly code: SourceErrorCode;
  readonly status: number | null;

  constructor(code: SourceErrorCode, status: number | null = null) {
    super(code);
    this.name = "SourceError";
    this.code = code;
    this.status = status;
  }
}

const DATASET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function discard(response: Response): void {
  // The body is not wanted, and an open one holds a connection.
  response.body?.cancel().catch(() => undefined);
}

/**
 * Reads a body as it arrives and stops, letting the rest go, as soon as it is more than the limit,
 * whatever the headers said. Only an answer with no stream to read (a stand-in) is read whole.
 */
async function readLimited(response: Response): Promise<string> {
  if (response.body === null) {
    const text = await response.text();
    if (text.length > SOURCE_LIMITS.maxBytes) throw new SourceError("too_large");
    return text;
  }
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > SOURCE_LIMITS.maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new SourceError("too_large");
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(whole);
}

/**
 * Reads one JSON document. A failure of the network, a 429 and a 5xx are tried again a few times; any other
 * answer that is not 200 is final. The size is limited by the header and again as the body is read.
 */
export async function getJson(
  net: Net,
  url: string,
  headers: Record<string, string> = {},
): Promise<unknown> {
  let last = new SourceError("network");
  for (let attempt = 1; attempt <= SOURCE_LIMITS.attempts; attempt += 1) {
    if (attempt > 1) await net.sleep(SOURCE_LIMITS.retryDelayMs * (attempt - 1));
    let response: Response;
    try {
      response = await net.fetch(url, {
        headers,
        signal: AbortSignal.timeout(SOURCE_LIMITS.timeoutMs),
      });
    } catch {
      last = new SourceError("network");
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      last = new SourceError("http_error", response.status);
      discard(response);
      continue;
    }
    if (!response.ok) {
      discard(response);
      throw new SourceError("http_error", response.status);
    }
    const announced = Number(response.headers.get("content-length") ?? "0");
    if (announced > SOURCE_LIMITS.maxBytes) {
      discard(response);
      throw new SourceError("too_large");
    }
    let text: string;
    try {
      text = await readLimited(response);
    } catch (error) {
      if (error instanceof SourceError) throw error;
      last = new SourceError("network");
      continue;
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new SourceError("bad_json");
    }
  }
  throw last;
}

const splitsSchema = z.object({
  splits: z.array(z.object({ config: z.string(), split: z.string() })),
});

const pageSchema = z.object({
  rows: z.array(
    z.object({
      row: z.record(z.string(), z.unknown()),
      truncated_cells: z.array(z.string()).optional(),
    }),
  ),
  num_rows_total: z.number().int().nonnegative(),
});

export interface RawRow {
  readonly row: Readonly<Record<string, unknown>>;
  readonly truncated: readonly string[];
}

function shapeOf<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SourceError("bad_shape");
  return result.data;
}

function checkDataset(dataset: string): void {
  if (!DATASET_NAME.test(dataset)) throw new RangeError("a dataset is named owner/name");
}

/** Every row of the test split of a dataset, a page at a time. */
export async function fetchRows(
  net: Net,
  dataset: string = SOURCE.dataset,
): Promise<{ rows: RawRow[]; total: number }> {
  checkDataset(dataset);
  const name = encodeURIComponent(dataset);
  const splits = shapeOf(
    splitsSchema,
    await getJson(net, `${SOURCE.datasetsServer}/splits?dataset=${name}`),
  );
  const test = splits.splits.find((one) => one.split === "test");
  if (test === undefined) throw new SourceError("no_test_split");
  const where = `dataset=${name}&config=${encodeURIComponent(test.config)}&split=test`;

  const rows: RawRow[] = [];
  let total = Number.POSITIVE_INFINITY;
  const pages = Math.ceil(SOURCE_LIMITS.maxRows / SOURCE_LIMITS.pageSize) + 1;
  for (let page = 0; page < pages && rows.length < total; page += 1) {
    const body = shapeOf(
      pageSchema,
      await getJson(
        net,
        `${SOURCE.datasetsServer}/rows?${where}&offset=${rows.length}&length=${SOURCE_LIMITS.pageSize}`,
      ),
    );
    if (body.num_rows_total > SOURCE_LIMITS.maxRows) throw new SourceError("too_many_rows");
    total = body.num_rows_total;
    if (body.rows.length === 0 && rows.length < total) throw new SourceError("short_page");
    for (const item of body.rows) {
      rows.push({ row: item.row, truncated: item.truncated_cells ?? [] });
    }
  }
  if (rows.length < total) throw new SourceError("short_page");
  return { rows: rows.slice(0, total), total };
}

const LICENCE = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,39}$/;

const cardSchema = z.object({
  cardData: z.object({ license: z.union([z.string(), z.array(z.string())]).optional() }).optional(),
});

/** The licence that the dataset says it has, or `unknown`. A failure here is not a failure of the run. */
export async function fetchDatasetLicence(
  net: Net,
  dataset: string = SOURCE.dataset,
): Promise<string> {
  checkDataset(dataset);
  try {
    const card = shapeOf(cardSchema, await getJson(net, `${SOURCE.hub}/api/datasets/${dataset}`));
    const declared = card.cardData?.license;
    const one = Array.isArray(declared) ? declared[0] : declared;
    return one !== undefined && LICENCE.test(one) ? one : "unknown";
  } catch (error) {
    if (error instanceof SourceError) return "unknown";
    throw error;
  }
}
