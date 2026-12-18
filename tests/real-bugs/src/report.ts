import { PROPOSAL_LIMITS } from "@codemugs/change-proposal";
import type { Spread, Summary } from "./summarise.js";

const spread = (value: Spread): string =>
  `min ${value.min}, median ${value.median}, 90th percentile ${value.p90}, max ${value.max}`;

const of = (count: number, total: number): string => `${count} of ${total}`;

/**
 * What a run says about the data. Every word here is this package's own, and the rest are numbers,
 * the names of repositories (which match `owner/name`), SPDX ids and names of languages from a fixed list:
 * nothing of what is in a row is repeated.
 */
export function formatSummary(
  summary: Summary,
  datasetLicence: string,
  repoLicences: Readonly<Record<string, string>>,
): string {
  const { scoped } = summary;
  const lines: string[] = [];
  lines.push(
    `Real bugs: the shape of SWE-bench Multilingual (the dataset says: licence ${datasetLicence})`,
  );
  lines.push(
    `read ${summary.read} rows: ${summary.usable} usable, ${summary.unusable} not, ${summary.truncated} with a field that the source cut short`,
  );
  const fields = Object.entries(summary.unusableFields).sort(([a], [b]) => a.localeCompare(b));
  if (fields.length > 0) {
    lines.push(`fields that made rows unusable: ${fields.map(([n, c]) => `${n} ${c}`).join(", ")}`);
  }
  const languages = Object.entries(summary.languages).sort(
    ([a, x], [b, y]) => y - x || a.localeCompare(b),
  );
  lines.push(
    `usable rows by the language of the fix: ${languages.map(([n, c]) => `${n} ${c}`).join(", ")}`,
  );
  lines.push("");
  lines.push(
    `JavaScript or TypeScript: ${scoped.rows} rows in ${scoped.repos.length} repositories (the licence is the project's own, read from GitHub)`,
  );
  for (const repo of scoped.repos) {
    lines.push(
      `  ${repo.repo}: ${repo.rows} rows, licence ${repoLicences[repo.repo] ?? "not asked"}`,
    );
  }
  lines.push(`the fix (without its tests): files changed ${spread(scoped.filesChanged)}`);
  lines.push(`the fix: lines changed ${spread(scoped.linesChanged)}`);
  lines.push(
    `the fix is in one file: ${of(scoped.oneFile, scoped.rows)}; within what a proposal may be today (at most ${PROPOSAL_LIMITS.maxEdits} hunks, ${PROPOSAL_LIMITS.maxEditSideCharacters} characters a side, ${PROPOSAL_LIMITS.maxEditCharacters} in all; a rough measure): ${of(scoped.withinLimits, scoped.rows)}; both: ${of(scoped.oneFileWithinLimits, scoped.rows)}`,
  );
  lines.push(
    `tests that the fix mends: ${spread(scoped.failToPass)}; rows with none: ${scoped.withoutFailToPass}`,
  );
  lines.push(`tests that must keep passing: ${spread(scoped.passToPass)}`);
  lines.push(
    `created ${scoped.firstCreated ?? "-"} to ${scoped.lastCreated ?? "-"}; ${scoped.versions} distinct versions`,
  );
  return lines.join("\n");
}

/** A workflow command's data: `%`, carriage returns and line breaks are written as GitHub reads them back. */
export function escapeCommandData(text: string): string {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

export function notice(title: string, text: string): string {
  return `::notice title=${title}::${escapeCommandData(text)}`;
}

export function failure(title: string, text: string): string {
  return `::error title=${title}::${escapeCommandData(text)}`;
}
