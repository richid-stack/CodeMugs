import { parseBug, type Bug } from "./rows.js";
import { fetchRepoLicences } from "./licences.js";
import { failure, formatSummary, notice } from "./report.js";
import { fetchDatasetLicence, fetchRows, SourceError, type Net } from "./source.js";
import { summarise } from "./summarise.js";

export interface Environment extends Net {
  /** The token of the run, if any. It is read-only, goes only to api.github.com and is never printed. */
  readonly token: string | undefined;
  readonly print: (line: string) => void;
  /** Where a run's summary page is written, when it has one. */
  readonly appendSummary?: (text: string) => Promise<void>;
}

/**
 * Reads the dataset and says what is in it. Nothing is stored: the data is fetched, counted and let go.
 * Returns the exit code: 0, or 1 when the dataset could not be read (the reason is a short code).
 */
export async function run(environment: Environment): Promise<number> {
  const { print } = environment;
  try {
    const { rows } = await fetchRows(environment);
    const bugs: Bug[] = [];
    const unusable: (readonly string[])[] = [];
    for (const raw of rows) {
      const parsed = parseBug(raw.row, raw.truncated);
      if (parsed.ok) bugs.push(parsed.bug);
      else unusable.push(parsed.fields);
    }
    const summary = summarise(bugs, unusable);
    const datasetLicence = await fetchDatasetLicence(environment);
    const repoLicences = await fetchRepoLicences(
      environment,
      summary.scoped.repos.map((one) => one.repo),
      environment.token,
    );
    const text = formatSummary(summary, datasetLicence, repoLicences);
    print(text);
    print(notice("Real bugs", text));
    await environment.appendSummary?.(`## Real bugs\n\n\`\`\`\n${text}\n\`\`\`\n`);
    return 0;
  } catch (error) {
    if (error instanceof SourceError) {
      const detail = error.status === null ? "" : ` (status ${error.status})`;
      const text = `The dataset could not be read: ${error.code}${detail}`;
      print(text);
      print(failure("Real bugs", text));
      return 1;
    }
    throw error;
  }
}
