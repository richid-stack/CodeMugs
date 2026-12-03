# root-cause-analysis

**Status:** In progress · Phase 4 Intelligence, first part ([ADR 0049](../../docs/architecture/decisions/0049-a-diagnosis-the-platform-checks.md)). The investigation core is written and tested with a scripted provider. **It has not been run against a real model, and nothing calls it.** A harness that grades it on the five demo faults is in [`tests/demo-incidents`](../../tests/demo-incidents/README.md) ([ADR 0050](../../docs/architecture/decisions/0050-measuring-a-diagnosis-shown-and-withheld.md)). A workflow runs that harness against a real provider by hand ([ADR 0051](../../docs/architecture/decisions/0051-running-the-diagnosis-evaluation-on-a-real-provider.md)); it was run on 2026-12-01 and 2026-12-03 on two free tiers (a Gemini model located 5 of 5 faults in one run and 4 of 5 in another; Groq's tier refused most cases for their size, until the files were chosen), which is a first sight and not a benchmark. A function that chooses which files an investigation is shown, so that an input can be small enough for such a tier, is written, tested, measured on the demo shop and was run with two free-tier models ([ADR 0052](../../docs/architecture/decisions/0052-choosing-the-files-that-a-diagnosis-is-shown.md)): it halved the input and let Groq's tier answer every case, and with the fault's file withheld Gemini blamed a wrong file more often than when it was shown every file.

Turns a finding into a ranked diagnosis with the evidence for it, and can conclude that the evidence is insufficient. The model proposes; the platform checks every quote against the material it was shown before anything is called a diagnosis.

## Interface

```ts
import { investigate } from "@codemugs/root-cause-analysis";

const diagnosis = await investigate(
  gateway, // a model gateway: the policy, the budget and the providers are its
  { organisationId, taskId }, // from the caller's authority, never from a request body
  {
    finding: { detector: "duplicate-orders", details: { customerId: "c-17", orders: 2 } },
    report: "I was charged twice for the same mug.", // optional, untrusted
    files: [{ path: "src/orders.ts", content }], // chosen by the caller
  },
);
// diagnosis.verdict: "diagnosed" | "insufficient_evidence"
// diagnosis.reason: null | "model_insufficient" | "no_supported_hypothesis"
// diagnosis.hypotheses: [{ file, explanation, confidence, evidence: [{ source, quote }] }], most likely first
// diagnosis.missing: what would be needed, when the model said it could not say
// diagnosis.checks: { proposed, unknownFile, unsupported, quotesNotFound }
// diagnosis.usage: { provider, model, inputTokens, outputTokens, costMicros, redactions }
```

## Choosing the files

```ts
import { chooseFiles } from "@codemugs/root-cause-analysis";

const { files, anchored, omitted } = chooseFiles({
  files: candidates, // { path, content }: what the caller can show; never more than it offers is returned
  finding,
  report,
  map, // optional: the repository's facts (roles, routes, imports), as the analyser gives them
  budget: { maxFiles: 8, maxCharacters: 12_000 }, // these are the defaults
});
// With no files there is nothing to ask a model about, and `investigate` refuses it (`no_files`).
const diagnosis =
  files.length > 0 ? await investigate(gateway, context, { finding, report, files }) : null;
```

A function of the evidence and the files, not a model: the same input gives the same choice, and what a file or a customer says cannot give it an instruction. A path that the evidence names comes first, then a route that a file serves (with the facts), then files that share the finding's words (BM25, so a word that every file has points nowhere), then what the best files import. **When nothing points anywhere it chooses nothing** (`anchored: false`) and does not fill the room. It is a heuristic and its quality is measured, on one small shop, in [ADR 0052](../../docs/architecture/decisions/0052-choosing-the-files-that-a-diagnosis-is-shown.md): at the default budget the fault's file was among the files chosen in 4 of 5 cases, and in 5 of 5 at 20,000 characters.

## What the check does

- A hypothesis stays only if its **file is one that was given** and **at least one quote is found** in the source it names (`finding`, `report` or a file's path). Quotes are compared with whitespace runs as one space and everything else exact, and must be at least ten characters.
- It keeps only the quotes that were found, and **lowers** the confidence to the share of them (never raises it). Ranked by that, with the model's order for equal ones.
- If the model says the evidence is insufficient, no hypothesis is shown. If it says it has a diagnosis and nothing survives, the answer is `insufficient_evidence` with the reason `no_supported_hypothesis`.

The check removes what is plainly unsupported. It does not show that an explanation is right: a model can quote true lines and conclude something false.

## Input

At most 20 files (20,000 characters each and 80,000 together), a finding of at most 8,000 characters as JSON, and a message of at most 4,000. A larger input is refused with an `InvestigationError` (a short code that names no value), not cut. A path is relative, with `/` between names, never `.` or `..`, and never `finding` or `report`. The finding, the message and each file are **data**, kept apart from the instructions by the gateway (invariant 2); the instructions hold nothing of them.

## Rules that hold

- It diagnoses and does nothing else: no decision, no plan, no change, and nothing in a diagnosis has authority (invariant 4). The explanations are the model's words, untrusted text for whoever shows them.
- What is sent, and to which provider, is the organisation's policy and the provider's terms ([ADR 0044](../../docs/architecture/decisions/0044-a-providers-terms-for-data.md)); the gateway's failures are passed on as they are.
- It holds no provider, ledger or database.

```bash
pnpm --filter @codemugs/root-cause-analysis test
```

## Not built

A run on a real model with the chosen files, choosing from a whole repository (where the content to rank comes from is an open question), excerpts of files instead of whole ones, evidence against a hypothesis, affected users, several findings at once, and a job or route that calls it.
