import {
  INSTRUCTIONS as PROPOSAL_INSTRUCTIONS,
  type ProposalAnswer,
} from "@codemugs/change-proposal";
import type { Answer } from "@codemugs/root-cause-analysis";
import type { ModelProvider, ProviderRequest } from "@codemugs/model-gateway";
import type { DiagnosisCase } from "./diagnosis-cases.js";
import { invertEdits } from "./edits.js";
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

/** What an answer is, whichever question it is to: a diagnosis or a change. */
export function scriptedProvider(behave: (request: ProviderRequest) => unknown): ModelProvider {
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

export type ProposalBehaviour = (request: ProviderRequest) => ProposalAnswer;

/**
 * A model that is asked both questions: the first answers the diagnosis and the second the request for a
 * change, told apart by the instructions that each one is sent.
 */
export function scriptedPipeline(diagnose: Behaviour, propose: ProposalBehaviour): ModelProvider {
  return scriptedProvider((request) =>
    request.system.includes(PROPOSAL_INSTRUCTIONS) ? propose(request) : diagnose(request),
  );
}

const CANNOT_PROPOSE: ProposalAnswer = {
  verdict: "cannot_propose",
  summary: "",
  edits: [],
  reason: "Not confident of a change.",
};

/** The path of the file that the diagnosis in a prompt names. */
function diagnosedFileIn(user: string): string {
  return /label="diagnosis" class="[a-z_]+">>>\nfile: (\S+)\n/.exec(user)?.[1] ?? "";
}

/** The text of a file in a prompt. */
function contentOf(user: string, path: string): string {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return (
    new RegExp(`class="source_code">>>\\npath: ${escaped}\\n\\n([\\s\\S]*?)\\n<<<END`).exec(
      user,
    )?.[1] ?? ""
  );
}

/** A model that is never able to propose a change. */
export const decliner: ProposalBehaviour = () => CANNOT_PROPOSE;

/**
 * A model that knows the fix and gives it, whatever the diagnosis says: the edits that undo what the fault
 * put into its file. Whether the platform lets them through is for the platform.
 */
export function referenceFix(incidents: readonly Incident[]): ProposalBehaviour {
  return (request) => {
    const incident = incidents.find(
      (candidate) => candidate.symptoms.detector === detectorIn(request.user),
    );
    if (incident === undefined) return CANNOT_PROPOSE;
    return {
      verdict: "proposed",
      summary: "Puts back what the fault changed.",
      edits: invertEdits(incident.edits).map((edit) => ({
        file: edit.file,
        find: edit.find.join("\n"),
        replace: edit.replace.join("\n"),
      })),
      reason: "",
    };
  };
}

/**
 * A model that gives a change that does nothing: a comment after the opening of a declaration in the
 * diagnosed file. It is a change that is well formed and in scope, and no more than that.
 */
export const commentOnly: ProposalBehaviour = (request) => {
  const file = diagnosedFileIn(request.user);
  const content = contentOf(request.user, file);
  const line = content
    .split("\n")
    .find((text) => /^export .*[{[]$/.test(text) && content.split(text).length === 2);
  if (line === undefined) return CANNOT_PROPOSE;
  return {
    verdict: "proposed",
    summary: "Adds a note.",
    edits: [{ file, find: line, replace: `${line} // reviewed` }],
    reason: "",
  };
};
