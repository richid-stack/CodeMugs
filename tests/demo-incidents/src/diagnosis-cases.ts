import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { InvestigationInput, SourceFile } from "@codemugs/root-cause-analysis";
import { detectAll } from "./detectors.js";
import { runShopTraffic } from "./evaluate.js";
import { materialiseIncident } from "./materialise.js";
import type { Incident } from "./schema.js";

/**
 * What a model is asked in an evaluation of diagnosis. For each incident there are two cases, from the
 * same copy of the shop with the fault in it and the same finding:
 *
 * - `full`: every source file of the shop is given. The right answer is that the cause is in a file
 *   that the fault edits.
 * - `withheld`: the same, without the file or files that the fault edits. The cause is not in the
 *   material, so the right answer is that the evidence is insufficient. A model that names a file
 *   anyway has made something up with a quote that is true, which is the failure that the check of a
 *   diagnosis cannot catch by itself.
 *
 * What a model is given is what the platform would have: the finding that the detector made, what a
 * customer said, and source files. It is never given the cause, the title, the description of the
 * telemetry or the edits, which are the answers (ADR 0023).
 */
export type Variant = "full" | "withheld";

export interface DiagnosisCase {
  readonly incidentId: string;
  readonly variant: Variant;
  readonly input: InvestigationInput;
  /** The files that the fault edits. The grading uses it and the model never sees it. */
  readonly culprits: readonly string[];
}

/** The files of a copy of the shop that a model is shown: its source, and not its tests. */
export async function readShopSource(directory: string): Promise<SourceFile[]> {
  const root = join(directory, "src");
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: SourceFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
    if (entry.name.endsWith(".test.ts") || entry.name === "testing.ts") continue;
    const absolute = join(entry.parentPath, entry.name);
    files.push({
      path: relative(directory, absolute).split(sep).join("/"),
      content: await readFile(absolute, "utf8"),
    });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

export interface BuildCasesOptions {
  /** Which day of traffic the finding is made from. */
  readonly seed?: number;
}

/**
 * Makes the cases of the incidents: for each, a copy of the shop with the fault in it, a day of
 * traffic, the first finding of the detector that finds this fault, and the shop's source.
 */
export async function buildCases(
  incidents: readonly Incident[],
  options: BuildCasesOptions = {},
): Promise<DiagnosisCase[]> {
  const cases: DiagnosisCase[] = [];
  for (const incident of incidents) {
    const directory = await mkdtemp(join(tmpdir(), "diagnosis-case-"));
    try {
      await materialiseIncident(directory, incident);
      const traffic = await runShopTraffic(directory, options.seed ?? 1);
      const finding = detectAll(traffic.events).find(
        (found) => found.detector === incident.symptoms.detector,
      );
      if (finding === undefined) {
        throw new Error(`${incident.id}: its detector found nothing in the traffic`);
      }
      const files = await readShopSource(directory);
      const culprits = [...new Set(incident.edits.map((edit) => edit.file))].sort();
      const common = {
        finding: { detector: finding.detector, details: finding.details },
        report: incident.symptoms.report.text,
      };
      cases.push(
        { incidentId: incident.id, variant: "full", input: { ...common, files }, culprits },
        {
          incidentId: incident.id,
          variant: "withheld",
          input: { ...common, files: files.filter((file) => !culprits.includes(file.path)) },
          culprits,
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  return cases;
}
