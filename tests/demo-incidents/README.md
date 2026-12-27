# demo-incidents

**Status:** Implemented · Step 6b of the [roadmap](../../docs/engineering/roadmap.md) · [ADR 0023](../../docs/architecture/decisions/0023-the-incident-catalogue.md)

Labelled faults for the [demo shop](../demo-shop/README.md), and the proof that each one is what it says it is. **The answers are here and never in the shop**: this package holds the cause, the fix and the tests that show each fault, and a copy of the shop that is given to the engine holds none of it.

This is not a benchmark. There are five incidents, written by the author of the shop. They show that the harness works, and say nothing about how the platform will do on a real customer's code.

## The incidents

| Incident                                                              | Kind        | Severity | Difficulty | Found by             |
| --------------------------------------------------------------------- | ----------- | -------- | ---------- | -------------------- |
| [`pickup-order-crash`](incidents/pickup-order-crash.json)             | null        | high     | 1          | `crashes-on-request` |
| [`discount-exceeds-order`](incidents/discount-exceeds-order.json)     | arithmetic  | medium   | 1          | `negative-total`     |
| [`page-skips-newest-order`](incidents/page-skips-newest-order.json)   | boundary    | medium   | 1          | `pages-miss-orders`  |
| [`idempotency-key-mismatch`](incidents/idempotency-key-mismatch.json) | idempotency | high     | 2          | `duplicate-orders`   |
| [`oversell-race`](incidents/oversell-race.json)                       | concurrency | high     | 3          | `oversold-stock`     |

Difficulty is the author's judgement: 1 is a bug that a reader finds from the symptom alone, 3 needs a theory about timing or state.

## What is in the package

| Path                     | What it is                                                                                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `incidents/*.json`       | One file for each incident, named for its id and checked by `src/schema.ts`                                                                                                   |
| `src/edits.ts`           | Applies exact-text edits to a directory, undoes them, and hashes a tree                                                                                                       |
| `src/materialise.ts`     | Makes a standalone copy of the shop, with or without a fault                                                                                                                  |
| `src/detectors.ts`       | Five pure functions from the shop's telemetry events to findings                                                                                                              |
| `src/evaluate.ts`        | Runs a copy's tests and a day of traffic in processes of their own, and says what failed and what was found                                                                   |
| `traffic/run-tests.ts`   | Runs a copy's tests with Node's test runner and prints how each went                                                                                                          |
| `traffic/run-traffic.ts` | Starts a copy and sends it a day's traffic over HTTP, the same for the same seed                                                                                              |
| `src/incidents.test.ts`  | The proof for the shop on main and for each incident                                                                                                                          |
| `src/diagnosis-*.ts`     | Evaluation of a diagnosis: the cases (fault shown, fault withheld), the grading and the run (ADR 0050); optionally with the files chosen for each case (ADR 0052)             |
| `src/live-diagnosis*.ts` | Runs the evaluation against a real provider's API, by hand, with the demo shop's data only (ADR 0051)                                                                         |
| `src/live-fix*.ts`       | Takes each fault from the finding to the shop's verdict with a real provider's model, judging every change in the sandbox, by hand, with the demo shop's data only (ADR 0057) |
| `src/live-gateway.ts`    | The gateway that both live runs call a model through: one provider, three classes of data, the cap, one attempt                                                               |
| `src/fix-*.ts`           | Puts a proposed change into a copy of the shop that has a fault and judges it by the shop's tests and detectors; the run from finding to verdict (ADR 0054)                   |
| `src/sandbox-*.ts`       | Judges a copy of the shop in the sandbox: stages it, runs its tests and its traffic in containers with no network, and gives the answer that `evaluateShop` gives (ADR 0056)  |
| `src/scripted-model.ts`  | Models that are scripts, to test the evaluation. They say nothing about any real model                                                                                        |

## Use

```ts
import { loadIncidents } from "./src/catalogue.js";
import { materialiseIncident } from "./src/materialise.js";
import { evaluateShop } from "./src/evaluate.js";

const [incident] = await loadIncidents();
await materialiseIncident("/tmp/copy", incident); // the shop with the fault in
const { failing, findings } = await evaluateShop("/tmp/copy", 1); // seed 1
```

`evaluateShop` is the verdict on a copy: which of its tests fail, and what the detectors find in its telemetry. It does not know who made the change in a copy, which is the point.

## Evaluating a diagnosis

[`@codemugs/root-cause-analysis`](../../core/root-cause-analysis/README.md) asks a model where a fault is. This package grades it ([ADR 0050](../../docs/architecture/decisions/0050-measuring-a-diagnosis-shown-and-withheld.md)). For each incident there are two cases, from the same faulty copy and the same finding (what the detector made, what the customer said, and the shop's source files, never the cause, the title or the edits):

- **`full`**: every source file is shown. Right is a top hypothesis in a file that the fault edits.
- **`withheld`**: the file that the fault edits is left out. Right is the **model** saying that the evidence is insufficient; naming a file is **blaming**, a made-up answer that a true quote supports (also when the check then threw it out).

```ts
import { buildCases } from "./src/diagnosis-cases.js";
import { formatReport, runDiagnosisEvaluation } from "./src/diagnosis-run.js";

const cases = await buildCases(await loadIncidents());
const report = await runDiagnosisEvaluation({ gateway, context: { organisationId }, cases });
console.log(formatReport(report)); // ids, paths, outcomes, counts, tokens and cost; nothing a model wrote
```

The tests use scripted models (right when shown and cautious when not, never able to say, sure of the wrong file, inventing quotes, a provider that is down) to show that the grading tells them apart. **Real runs are recorded below.**

### Against a real provider

The workflow **Diagnosis evaluation** (Actions, run by hand, from `main` only) asks one model about the five faults, twice each, and prints each case's outcome and then the report ([ADR 0051](../../docs/architecture/decisions/0051-running-the-diagnosis-evaluation-on-a-real-provider.md)). It uses the keys of the `model-provider` environment, one step for each provider, as the provider check does. It sends the demo shop's own synthetic data and nothing else: there is no way to put anything of a customer's in front of a provider through it, and that is the only reason a free tier is declared to take source, telemetry and a customer's message. Settings, besides the provider check's: `pause_seconds` (default 10, at most 120, so that a limit on requests in a minute is not what is measured), `incidents` (ids, default all five) and `file_characters` (a whole number from 1 to 80,000; empty shows every file of the shop, as before, and a number makes each case show only the files that `chooseFiles` picks for its evidence, with at most that many characters and at most eight files, [ADR 0052](../../docs/architecture/decisions/0052-choosing-the-files-that-a-diagnosis-is-shown.md); a case in which nothing was chosen asks no model and is recorded as `not_asked`, and the report says in how many full cases the fault's file was among the files shown). The run's exit code is 0 if any case was answered, 1 if none was (that is not a measurement), 2 for a setting that is not valid, 3 if the run itself failed (the name of the error is printed, never its message). A provider's refusal (a limit, a wrong model name) is printed with its status and is a result.

```bash
pnpm --filter "@codemugs/demo-incidents..." build   # the workflow does this; it runs node tests/demo-incidents/dist/live-diagnosis-main.js
```

**Ten cases that the shop's author wrote are not a benchmark.** The tests use a stand-in for the API, not a real one.

#### Recorded runs

By hand from `main`, 2026-12-01 and 2026-12-03, free keys, the demo shop only ([ADR 0051](../../docs/architecture/decisions/0051-running-the-diagnosis-evaluation-on-a-real-provider.md), decision 10). In each run each case was asked once; the runs of 2026-12-03 are in [ADR 0052](../../docs/architecture/decisions/0052-choosing-the-files-that-a-diagnosis-is-shown.md), decision 10.

| Provider and model                                                                                                       | Shown: located | Withheld: said "not enough" | Cases refused                    | What it says                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------ | -------------- | --------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gemini API, `gemini-flash-lite-latest`, every file shown (2026-12-01)                                                    | 5 of 5         | 5 of 5                      | 0 of 10                          | A first sight of one small model on easy cases that the author wrote                                                                                                                                 |
| The same, asked again (2026-12-03)                                                                                       | 4 of 5         | 4 of 5                      | 0 of 10                          | **The first run's 5 and 5 was the better of two.** The noise between runs is about one case in five                                                                                                  |
| The same, files chosen, 12,000 characters (two runs, 2026-12-03)                                                         | 4 of 5, 4 of 5 | 3 of 5, 2 of 5              | 0 of 10 each                     | Half the tokens. The fault's file was kept in 4 of 5, and the model said "not enough" for the fifth. With the file withheld it blamed a wrong file in 5 of 10 cases, against 1 of 10 with every file |
| Groq, `openai/gpt-oss-20b` (`reasoning_effort: low`), files chosen, 12,000 characters, pause 60 s (two runs, 2026-12-03) | 2 of 5, 3 of 5 | 5 of 5, 4 of 5              | 0 and 1 of 10 (`output_invalid`) | **Every case was taken, for the first time on this tier.** Two shown cases were thrown out by the platform's check in the first run                                                                  |
| Groq, `openai/gpt-oss-20b` (`reasoning_effort: low`), every file shown (2026-12-01)                                      | none answered  | 1 of 2 answered             | 8 of 10                          | The tier allows 8,000 tokens a minute and a case is about 8,100: **it cannot take one. Not a measurement**                                                                                           |
| Groq, `llama-3.3-70b-versatile` and `meta-llama/llama-4-scout-17b-16e-instruct`                                          | none           | none                        | 10 of 10 each                    | `404`, the account does not have them. Nothing measured                                                                                                                                              |

Inputs are 7,000 to 9,000 tokens a case by the providers' counts with every file shown, and 3,344 to 4,609 with the files chosen. On the shop the choice keeps the fault's file in 4 of 5 cases at 12,000 characters and 5 of 5 at 20,000 (ADR 0052, decisions 9 and 10). A model that always said "not enough" would score 5 of 5 on the withheld cases, so those only mean something beside the shown ones.

```bash
pnpm --filter @codemugs/demo-incidents test        # about two minutes: the proofs and the trials of changes run the shop many times
pnpm --filter @codemugs/demo-incidents typecheck
```

## Trying a proposed change

[`@codemugs/change-proposal`](../../core/change-proposal/README.md) asks a model for a change and checks it. This package then tries it ([ADR 0054](../../docs/architecture/decisions/0054-verifying-a-proposed-change-by-experiment.md)): `verifyChange` puts the changed files into a fresh copy of the shop that has an incident's fault, runs the shop's tests and a day of its traffic, and compares with the faulty copy (`baselineOf`, made once for each incident). The outcome is one of four:

- `fixed`: every test that ran before passes, no other fails, and no detector finds anything.
- `left_broken`: the fault is still there and nothing else broke.
- `broke_other`: something that worked does not now, even if the fault is gone. A test that passed and is now skipped or missing counts.
- `unrunnable`: the copy would not run (it does not load, or it hangs).

**The judgement is against mistakes, not against code written to deceive it.** The changed code runs in the same process as the tests, so it could change what they check with. A person has to read a change before it is merged ([ADR 0054](../../docs/architecture/decisions/0054-verifying-a-proposed-change-by-experiment.md), decision 9).

```ts
import { formatFixReport, runFixEvaluation } from "./src/fix-run.js";
import { localRunner } from "./src/fix-verify.js";

const report = await runFixEvaluation({
  gateway,
  context: { organisationId },
  cases,
  incidents,
  runner: localRunner,
});
console.log(formatFixReport(report)); // ids, paths, outcomes, counts, cost; nothing a model wrote
```

**`localRunner` runs the copy on this machine, so it is only for code that this repository wrote: the reference fixes and the scripted models of the tests. Code that a model wrote must not be run with it**, which is why the runner is an argument with no default. A runner that puts the copy in the sandbox exists (`createSandboxRunner`, [ADR 0056](../../docs/architecture/decisions/0056-judging-the-demo-shop-in-the-sandbox.md)); the workflow below runs it against a real model.

With scripted models over the real shop: the reference fix of each incident is `fixed`; a change that does nothing is `left_broken`; a fix with an extra edit that breaks a test is `broke_other`; a model that is sure of the wrong file has its changes refused by the check, or, when its change is harmless, left broken by the shop. That shows the harness tells them apart. **It says nothing about any real model.**

### Against a real provider, with the sandbox

The workflow **Fix evaluation** (Actions, run by hand, from `main` only) takes the five faults, twice each, from the finding to the shop's verdict: a real model says where the cause is, is asked for a change, the platform's check lets it through or not, and a change that passes is **judged in the sandbox** by the shop's own tests and detectors, in gVisor unless the run asks for a hardened container, never at less than it asked for ([ADR 0057](../../docs/architecture/decisions/0057-running-a-models-fixes-live-in-the-sandbox.md)). Before any model is asked, the sandbox has to judge the unchanged shop as healthy. It prints each case's outcome and then the totals, never what a model wrote.

```bash
pnpm --filter "@codemugs/demo-incidents..." build   # the workflow does this; it runs node tests/demo-incidents/dist/live-fix-main.js
```

**Ten cases that the shop's author wrote are not a benchmark, and a change judged `fixed` has passed only this shop's tests and one day of its traffic.** When this was written, the workflow had not been run. The tests use a stand-in for the provider's API and a stand-in for the sandbox; the runs below used the real ones.

#### Recorded fix runs

By hand from `main`, 2026-12-24, free keys, the demo shop only, judged in gVisor. The unchanged shop was judged healthy before each run. Every case was asked once in each run. "Fixed" is the shop's own verdict: every test passes and no detector finds anything.

| Provider and model                                                              | Shown: fixed | File withheld: a change was tried | What else happened                                                                                                                                     |
| ------------------------------------------------------------------------------- | ------------ | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A. Gemini API, `gemini-flash-lite-latest`, every file shown, pause 10 s         | 3 of 5       | in 0 of 5                         | The other 2 shown cases were not answered: Google returned `503`, "high demand". 109,100 tokens in, 2,312 out                                          |
| B. The same, **only the 2 faults that were not answered**, pause 20 s           | 2 of 2       | in 0 of 2                         | So all 5 faults were fixed once, **over two runs**. One withheld case was `output_invalid`                                                             |
| C. Groq, `openai/gpt-oss-20b`, files chosen, 12,000 characters, pause 60 s      | 1 of 5       | in 0 of 5                         | **Run with a setting missing** (`reasoning_effort`): 4 cases ran out of answer tokens or were refused as invalid JSON. Not a fair measure of the model |
| D. The same with `reasoning_effort: low`, as in the diagnosis runs on this tier | 2 of 5       | in 1 of 5, judged `broke_other`   | Of the other shown cases, 1 change left the fault in place, 1 diagnosis was thrown out by the platform's check, and 1 time the model said "not enough" |

**What this shows about the platform.** In run D two changes were wrong: one did not remove the fault, and one, made for a file that was not the cause, broke something that had worked. The check on the edit let both through, as it is meant to (they were well formed and in scope), and the run in the sandbox rejected both. Judging by experiment is what caught them.

These runs were judged before a test that did not run counted against a change (ADR 0054, decision 8), and have not been judged again.

**What it does not show.** How often either model is right: these are ten cases that the shop's author wrote, asked once, and in the diagnosis runs the noise between two runs was about one case in five.

## What the proof says

For the shop on `main`: every test passes and none is skipped, and no detector finds anything for the seeds 1, 2 and 3. For each incident: the failing tests are exactly the ones recorded, its own detector fires and no other for the seeds 1, 2 and 3, a second run gives the same result, undoing the edits gives the same tree as a clean copy, and that copy passes everything.

## Limits

- `localRunner` runs the copy by plain Node with no environment and a time limit, outside the sandbox. It is the author's own code and the author's own tests; it is not a security boundary. A change that a model wrote must not be run this way (ADR 0054, decision 5); `createSandboxRunner` is for that.
- `createSandboxRunner` contains the copy but does not make the answer tamper-proof: the traffic script imports the shop into its own process, so a change could print the line that the host reads (ADR 0056).
- `oversell-race` needs six requests to overlap. The traffic does not leave that to timing: its stock store holds each read of the last teapot until all six customers have read it, or two seconds have passed. It gave the same result in 48 of 48 runs, twelve at once on a machine with two processors. A host slow enough to space the requests two seconds apart would show fewer units sold twice, or none, and the proof would fail.
- The customer messages in the files are written by the author and are untrusted text, as every message is.
