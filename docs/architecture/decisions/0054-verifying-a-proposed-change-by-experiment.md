# 0054. Verifying a proposed change by experiment on the demo shop

- **Status:** Accepted for the part that is built: the experiment and the run that uses it, tested with scripted models over the real demo shop. Step 9c of the roadmap, second part, after [ADR 0053](0053-checking-a-change-before-it-is-applied.md). **Not run against a real model, and nothing runs a model's code yet** (see decision 5). Whether any real model proposes changes that pass is not known.
- **Date:** 2026-12-09

## Context

[ADR 0053](0053-checking-a-change-before-it-is-applied.md) made a proposal something that can be checked before it is applied: exact edits, in scope, found once, all or nothing. A change that passes is well formed. It is **not known to fix anything**, and the runs of [ADR 0052](0052-choosing-the-files-that-a-diagnosis-is-shown.md) showed why that matters: a model that blames the wrong file and quotes true lines from it passes every check of the text. What can catch it is an experiment that the model has no part in (invariant 5): put the change into a copy of the application that has the fault, and let the application's own tests and its fault detector say what came of it.

The demo shop is the one application where that can be done today, because each of its five faults comes with the tests that witness it and a detector that finds it ([ADR 0023](0023-the-incident-catalogue.md)).

## Decisions

1. **The shop judges, and nothing the model said.** A change in a copy of the shop comes to one of four outcomes, from the shop's tests and the detectors over a day of its traffic:
   - `fixed`: every test of the shop passes and no detector finds anything.
   - `left_broken`: nothing that worked is broken, and the fault is still there (a test that failed still fails, or a detector still finds something).
   - `broke_other`: something that worked before does not now: a test that passed fails, or a detector that found nothing finds something. This is so even if the fault itself is gone.
   - `unrunnable`: the shop's tests or its traffic could not be run with the change in (it does not load, it hangs, it printed nothing that could be read).
2. **Compared with the faulty copy, made once for each incident.** `baselineOf` runs the copy with the fault and no change, with the seed of the run. `classify` compares: a test that failed before and fails now is still failing, and one that passed and fails now is newly failing. `fixed` is an absolute bar (nothing fails, nothing is found) and not a relative one, so a change that leaves a failing test is not fixed however many it mended.
3. **The change goes in as the proposal gives it: whole files.** `verifyChange` writes each changed file into a fresh copy that has the incident's fault, and runs it. The paths have to be the same shape as the paths of an incident's own edits (`src/…ts`, no empty part, no `.` or `..`), so a change cannot write outside the copy; a path that is not is a mistake of the caller and throws. What a change **may** touch (tests, pipelines, manifests) is the check of the proposal's, and is not repeated here.
4. **A copy that cannot run is a verdict, and any other failure stops the run.** A `HarnessError` (the child process did not finish, or did not say) is `unrunnable`: it is what the change did. Anything else is the harness's own mistake and is thrown. Each copy is in a directory of its own, removed however the run ends.
5. **A runner is required, and the one that exists runs code on this machine.** `runFixEvaluation` has no default runner. `localRunner` runs the copy as a child process of the process that started it, with plain Node and no environment variables. **That is right only for code that this repository wrote**: the reference fixes and the scripted models of the tests. Code that a model wrote must not run there. In a run with a real model it would run next to whatever its parent can reach, API keys included (invariant 8: anything built from outside this repository runs only in the sandbox, [ADR 0007](0007-build-the-sandbox-early.md)). The sandbox exists ([ADR 0025](0025-analysis-in-the-sandbox.md) runs the analyser in it), and a runner that puts a copy of the shop in it is the thing that a live run needs. **That runner was built afterwards ([ADR 0056](0056-judging-the-demo-shop-in-the-sandbox.md)). No workflow or command runs this against a model yet.**
6. **The run takes each case from the finding to the verdict**, one after the other. The investigation is run as before; its top hypothesis is given to the proposal as the diagnosis; a change that passes the check is put into a copy and judged. What is shown is what the investigation was shown, so a `withheld` case is one where the cause is not in the files, and a model that names a file anyway has a wrong diagnosis. What becomes of its change (declined, refused by the check, tried and found not to work, or, in principle, fixed anyway) is counted separately, because it is the reason for the experiment.
   - The diagnosis's class is **`customer_communications` when the case has a customer's message, and `source_code` when it has none**: the explanation was written by a model that was shown the message, and may repeat it ([ADR 0053](0053-checking-a-change-before-it-is-applied.md) decision 10).
   - Calls are named apart by task: `dx-<run>-<case>-<incident>-<variant>` for the diagnosis and `fx-…` for the change, so that a budget can limit each.
   - One request at a time, with an optional pause (at most two minutes) before every request but the first, as in the evaluation of diagnosis.
   - A call that fails is a result with its code and what it was billed, not a stop. A case where the choice of files chose none is `not_asked` and no model is called. A case that cannot be taken at all (an incident that was not given, a run id that is not eight hexadecimal characters) throws.
7. **The report holds no model text.** Ids, paths in the demo shop, outcomes, short codes, counts, tokens and cost. Not an explanation, a summary or an edit.

## What the tests show, and what they do not

With scripted models over the real shop (84 tests, about 90 seconds; judging one copy takes under a second):

- The reference fix of each of the five incidents is judged `fixed`. The faulty copy of each fails the tests that witness it and shows its detector. A change that changes nothing is `left_broken`, with exactly the tests that failed still failing. A fix with an extra edit that breaks something (a tax rate) is `broke_other`, though the fault is gone. A file that is not code is `unrunnable`.
- A model that knows the fix gets 5 of 5 `fixed` where the fault is shown, and where it is withheld says the evidence is insufficient and no change is asked for.
- A model that is sure of the wrong file, and knows the fix, has all 10 of its changes refused by the check of the proposal (`out_of_scope` where the file is shown, `unknown_file` where it was withheld). A model that is sure of the wrong file and proposes a harmless change in it has all 10 pass the check and **all 10 judged `left_broken` by the shop**. That second one is the case the experiment is for.

A planted-fault check on the new code (44 small changes to the verdict, the run, the task names, the pause, the cost and the summary) found every one caught; two were missed at first, because nothing checked that a successful change's cost is added to the diagnosis's, and a test was added for it. These show that the harness tells those cases apart. **They say nothing about any real model**: no real model has been asked for a change. The five incidents are ten cases that the shop's author wrote.

A change judged `fixed` passes this shop's own tests and one day of its traffic. That is not shown to be a right change in any other sense: a test that does not test it, or traffic that does not reach it, passes it too. The tests that witness each incident were shown to fail with the fault and pass without ([ADR 0023](0023-the-incident-catalogue.md)).

## Consequences

- **`tests/demo-incidents` depends on `@codemugs/change-proposal`.** It is a private package of tests and a harness, and nothing that ships depends on it.
- **A hang costs a timeout.** A change that makes the shop's code loop at load was observed to take the full two minutes before it was called `unrunnable`. For a few cases that is tolerable; for a live run the limit should come from the sandbox's policy and be much shorter.
- **One seed.** The traffic is one day, the same for the same seed. A change that passes one day may fail another, and repeating seeds is not done.
- **The detectors are the five of this shop.**
- **Free providers.** The same rule as before ([ADR 0044](0044-a-providers-terms-for-data.md)): a free tier that may read what it is sent holds only synthetic data. Sending the code of an open-source project (not a customer's) to a free tier for an evaluation is a decision that has not been made, and nothing here takes it.

## Planned (not built)

- **A runner that puts a copy of the shop in the sandbox**, with no network and limits from its policy, so that a change that a model wrote can be judged without running next to a key. Built since: [ADR 0056](0056-judging-the-demo-shop-in-the-sandbox.md). Nothing calls it yet, so no model's code is run.
- **A run on a real model** (the two free tiers, synthetic data only), by hand and recorded, in a workflow of its own, with the same honesty as before.
- Several candidate changes for a case, tried in turn and the one that the tests pass kept (the tests choose, not the model); more than one seed; measuring how often an exact match fails before deciding whether to forgive whitespace.
- **Real bugs from outside the shop** (public datasets of faults in open-source projects, fetched at run time and never copied into this repository), which needs the sandbox runner first.
