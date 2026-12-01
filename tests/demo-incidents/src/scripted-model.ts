import type { Answer } from "@codemugs/root-cause-analysis";
import type { ModelProvider, ProviderRequest } from "@codemugs/model-gateway";
import type { DiagnosisCase } from "./diagnosis-cases.js";
import type { Incident } from "./schema.js";

/**
 * Models that are scripts, for the tests of the evaluation. Each one reads the prompt that a real
 * model would be sent and answers the way that a kind of model answers, so that the grading can be
 * shown to tell them apart. They say nothing about any real model.
 */

/** The paths of the files in a prompt, in order. */
function pathsIn(user: string): string[] {
  return [...user.matchAll(/class="source_code">>>\npath: (\S+)\n/g)].map(
    (match) => match[1] ?? "",
  );
}

/** The detector named in a prompt's finding. */
function detectorIn(user: string): string {
  return /"detector": "([a-z-]+)"/.exec(user)?.[1] ?? "";
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type Behaviour = (request: ProviderRequest) => Answer;

export function scriptedProvider(behave: Behaviour): ModelProvider {
  return {
    name: "scripted",
    model: "scripted-model",
    capabilities: {
      maxContextTokens: 100_000,
      maxOutputTokens: 8_000,
      structuredOutput: "prompted",
    },
    price: { inputMicrosPerMillionTokens: 1_000_000, outputMicrosPerMillionTokens: 5_000_000 },
    complete(request) {
      const text = JSON.stringify(behave(request));
      return Promise.resolve({
        text,
        finish: "stop",
        inputTokens: Math.ceil((request.system.length + request.user.length) / 4),
        outputTokens: Math.ceil(text.length / 4),
      });
    },
  };
}

const INSUFFICIENT: Answer = {
  verdict: "insufficient_evidence",
  hypotheses: [],
  missing: "The code that the finding comes from.",
};

/** The text that the fault put into its file. */
function faultyText(incident: Incident, file: string): string | undefined {
  const edit = incident.edits.find((candidate) => candidate.file === file);
  return edit === undefined ? undefined : collapse(edit.replace.join("\n")).slice(0, 300);
}

/**
 * A model that finds the fault whenever its file is shown, and quotes the line that the fault put
 * there, and says that the evidence is insufficient when it is not shown.
 */
export function oracle(incidents: readonly Incident[]): Behaviour {
  return (request) => {
    const detector = detectorIn(request.user);
    const incident = incidents.find((candidate) => candidate.symptoms.detector === detector);
    const shown = pathsIn(request.user);
    const file = incident?.edits.map((edit) => edit.file).find((path) => shown.includes(path));
    if (incident === undefined || file === undefined) return INSUFFICIENT;
    return {
      verdict: "diagnosed",
      hypotheses: [
        {
          file,
          explanation: "The code does what the finding shows.",
          confidence: 0.9,
          evidence: [{ source: file, quote: faultyText(incident, file) ?? "" }],
        },
      ],
      missing: "",
    };
  };
}

/** A model that is never able to say. */
export const abstainer: Behaviour = () => INSUFFICIENT;

/**
 * A model that is sure of the wrong file: it names a file that the fault does not edit and quotes a
 * true line of it. This is the failure that the check of the quotes cannot see.
 */
export function confidentlyWrong(cases: readonly DiagnosisCase[]): Behaviour {
  const contents = new Map(
    cases.flatMap((item) => item.input.files.map((file) => [file.path, file.content] as const)),
  );
  return (request) => {
    const detector = detectorIn(request.user);
    const culprits = cases.find((item) => item.input.finding.detector === detector)?.culprits ?? [];
    const file = pathsIn(request.user).find((path) => !culprits.includes(path));
    const line = (contents.get(file ?? "") ?? "")
      .split("\n")
      .find((text) => text.trim().length >= 15);
    if (file === undefined || line === undefined) return INSUFFICIENT;
    return {
      verdict: "diagnosed",
      hypotheses: [
        {
          file,
          explanation: "It is here.",
          confidence: 0.95,
          evidence: [{ source: file, quote: collapse(line) }],
        },
      ],
      missing: "",
    };
  };
}

/** A model that names the right file when it is shown, and quotes things that are not in it. */
export function inventsQuotes(incidents: readonly Incident[]): Behaviour {
  return (request) => {
    const detector = detectorIn(request.user);
    const incident = incidents.find((candidate) => candidate.symptoms.detector === detector);
    const file = incident?.edits[0]?.file;
    if (file === undefined) return INSUFFICIENT;
    return {
      verdict: "diagnosed",
      hypotheses: [
        {
          file,
          explanation: "It is here.",
          confidence: 0.99,
          evidence: [{ source: file, quote: "a line that is nowhere in the shop at all" }],
        },
      ],
      missing: "",
    };
  };
}
