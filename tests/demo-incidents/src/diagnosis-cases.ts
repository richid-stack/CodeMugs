import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  chooseFiles,
  type FileBudget,
  type InvestigationInput,
  type SourceFile,
} from "@codemugs/root-cause-analysis";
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

/** What choosing the files did to a case (ADR 0052). */
export interface SelectionStats {
  /** The files and the characters that the shop had to show, and what was chosen of them. */
  readonly offered: number;
  readonly chosen: number;
  readonly offeredCharacters: number;
  readonly chosenCharacters: number;
  /**
   * For `full`: whether every file that the fault edits was among those chosen, which is what a model needs
   * to be able to find the cause. `null` for `withheld`, where there is none to keep.
   */
  readonly culpritsKept: boolean | null;
}

export interface DiagnosisCase {
  readonly incidentId: string;
  readonly variant: Variant;
  /** With a budget for the files, `files` is what was chosen, and may be none, in which case no model is asked. */
  readonly input: InvestigationInput;
  /** `null` when every file is shown. */
  readonly selection: SelectionStats | null;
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
  /**
   * Chooses the files that are shown with `chooseFiles`, from the evidence of the case, within this
   * budget (what is not given is the default of `chooseFiles`). Without it, every file is shown.
   */
  readonly fileBudget?: Partial<FileBudget>;
}

const characters = (files: readonly SourceFile[]): number =>
  files.reduce((sum, file) => sum + file.content.length, 0);

/** What a case shows: every file, or the files that are chosen for its evidence, and what that did. */
function show(
  offered: readonly SourceFile[],
  common: Pick<InvestigationInput, "finding" | "report">,
  culprits: readonly string[],
  variant: Variant,
  budget: Partial<FileBudget> | undefined,
): Pick<DiagnosisCase, "input" | "selection"> {
  if (budget === undefined) return { input: { ...common, files: offered }, selection: null };
  const { files } = chooseFiles({ ...common, files: offered, budget });
  return {
    input: { ...common, files },
    selection: {
      offered: offered.length,
      chosen: files.length,
      offeredCharacters: characters(offered),
      chosenCharacters: characters(files),
      culpritsKept:
        variant === "full" ? culprits.every((path) => files.some((f) => f.path === path)) : null,
    },
  };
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
      const without = files.filter((file) => !culprits.includes(file.path));
      cases.push(
        {
          incidentId: incident.id,
          variant: "full",
          ...show(files, common, culprits, "full", options.fileBudget),
          culprits,
        },
        {
          incidentId: incident.id,
          variant: "withheld",
          ...show(without, common, culprits, "withheld", options.fileBudget),
          culprits,
        },
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  return cases;
}
