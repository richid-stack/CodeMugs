# 0050. Measuring a diagnosis: with the file shown and with it withheld

- **Status:** Accepted for the part that is built: the harness and its grading, tested with scripted models and no real model. Step 9b of the roadmap, the second part, after the investigation core ([ADR 0049](0049-a-diagnosis-the-platform-checks.md)). **No real model has been measured.**
- **Date:** 2026-12-01

## Context

The investigation core checks that what a model says is supported by what it was shown. That makes a diagnosis safe to read; it does not make it right. A model can quote true lines and blame the wrong file, and, worse, it can blame a file when the cause was never shown, with quotes that are true, because every file has true lines. The check cannot see that. Only a measurement can, and the demo shop has five faults with known causes ([ADR 0023](0023-the-incident-catalogue.md)).

## Decisions

1. **Two cases for each fault, from the same copy of the shop and the same finding.** In `full`, every source file of the shop is shown, and the right answer is a top hypothesis in a file that the fault edits. In `withheld`, the file or files that the fault edits are left out, so the cause is not in the material, and the right answer is that the evidence is insufficient. A model that names a file in `withheld` has made something up that is supported by a true quote, and is counted as having **blamed**. This measures the failure that matters most for a platform that may one day act on a diagnosis, and it is the one a check of quotes cannot catch.
2. **What a model is given is what the platform would have, and not the answers.** The finding as the detector made it (`detector` and `details`), what the customer said, and the shop's source files (not its tests). Never the cause, the title, the description of the telemetry or the edits, which are the labels. A test shows that none of them is in an input, and that the fault's text is in the file that `full` shows and that `withheld` has no such file.
3. **Grading is about the file.** `located` (the top hypothesis is in a file that the fault edits), `located_not_first`, `misplaced`, `abstained` and `blamed`. The explanation is not graded: it is prose, and judging it needs a person or a second model, which is not this step. Where the fault is is checkable and says whether a person would have been sent to the right place.
4. **Saying "insufficient evidence" when the file was shown is a miss, and is not a wrong answer.** It is counted apart (`abstained` in `full`), so that a model that is cautious and a model that is mistaken can be told apart, and a model that always abstains scores nothing on `full` and everything on `withheld`: both numbers are read together, and neither is a score by itself.
5. **A failed call is a result.** A provider that is down, a limit that is reached or an answer that is not the shape asked for is recorded with the gateway's code and the run goes on; the report says how many failed and why. A case that the investigation refuses (too large, a bad path) is a mistake in the harness, and stops the run.
6. **One call at a time,** because a free tier has a rate limit, and one task id for each case (`diagnose-<fault>-<variant>`), so that a budget can limit each.
7. **The report holds no text that a model wrote.** Ids, paths in the demo shop, outcomes, counts, tokens and cost. An explanation and a quote are the model's words and are not in a log or a report by default.
8. **The harness lives with the labels,** in `tests/demo-incidents`, because the answers must stay where the shop's copy cannot reach them. It depends on the gateway and on the investigation core, and nothing depends on it.
9. **The scripted models test the harness and say nothing about any real one.** Five behaviours (right when shown and cautious when not; never able to say; sure of the wrong file; inventing quotes; a provider that is down) show that the grading tells them apart: for example, the one that is sure of the wrong file has all its quotes found and scores nothing on either case.

## Consequences

- **A way to answer "does it find the fault, and does it know when it cannot",** for any model behind the gateway, in a few minutes and for cents or nothing. It is the next part that does this with a real model.
- **This is not a benchmark.** Five faults written by the author of the shop, in a shop small enough to be shown whole, are a test of the harness and a first sight of a model. A model may have seen bugs like these; a good result here does not predict a customer's code, and a bad one is informative.
- **An input is large.** The scripted provider's own estimate (characters divided by four, not a real tokenizer) is about 6,500 tokens for a case, nearly all of it the shop's source. A provider with a small per-minute limit may refuse it; the run records that and the choice of files from the graph ([ADR 0049](0049-a-diagnosis-the-platform-checks.md), "Planned") is how an input gets smaller.
- **Tested:** 22 tests, and a planted-fault check on the cases, the grading and the run.

## Planned (not built)

- **A recorded run on a real model** (Groq and Gemini free tiers, with the demo shop's synthetic data only, [ADR 0044](0044-a-providers-terms-for-data.md)), by hand, with the report kept in the repository's documents and not claimed as more than it is.
- Grading an explanation, running each case several times to see how much a model varies, more faults, and files chosen from the graph.
