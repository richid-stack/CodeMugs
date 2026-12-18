# 0055. Reading real bugs from a public dataset, at run time

- **Status:** Accepted for the part built: a package and a workflow that fetch a public dataset of real bugs, count and measure it, and print the result. Step 9c, beside [ADR 0054](0054-verifying-a-proposed-change-by-experiment.md). **Nothing from the dataset is run, built or sent to a model, and the workflow has been run once against the real source (2026-12-18, see the end).** What it finds is recorded in the section at the end once it has been.
- **Date:** 2026-12-18

## Context

Everything measured so far was measured on five faults that the demo shop's author wrote, asked twice each ([ADR 0050](0050-measuring-a-diagnosis-shown-and-withheld.md)). That shows that the harness works and says very little about real code. Public datasets of real bugs exist: each row is a real issue in an open-source project, the change that fixed it, and the tests that fail before and pass after. SWE-bench Multilingual is one: by its own card, 300 rows in 41 repositories, MIT, with JavaScript (26 rows) and TypeScript (17), the languages that the platform's own demo and analyser are written for. It is the natural next yardstick.

Before anything is built on it, what is in it should be known from the data itself and not from a description of it: how many rows, in which projects, how large the fixes are (the platform's changes are limited, [ADR 0053](0053-checking-a-change-before-it-is-applied.md)), and under which licences.

## Decisions

1. **The data is fetched when a workflow runs, and is never stored.** Nothing of it is committed, uploaded as an artifact or kept in a cache. The licence of the dataset (MIT, by its card) covers the dataset's own work and not the code in each row, which is the project's own under the project's licence; and this repository should not hold other people's code. A later step that needs rows fetches them again, which is 1.9 MB.
2. **Every row is untrusted data** (invariant 2). It is read through a schema that names only the fields that are measured (the id, the repository, the commit, the date, the version, the fix as a diff, and the names of the tests, which are only counted); every other field is dropped unread. A row that does not fit is counted, with the names of the fields that were wrong, and not guessed at. **Only strings of a known shape are ever printed**: repository names that match `owner/name`, SPDX licence ids, language names from a fixed list, and numbers. Nothing that a row says is repeated, and what is printed for the workflow's log is escaped so that it cannot become a command of its own.
3. **It is read from Hugging Face's datasets server**, as JSON pages of 100 rows, from a host that is written into the code and chosen by nothing that is read. The limits are 1,000 rows, 25 MB for an answer, 30 seconds for a request, and three attempts for a 429, a 5xx or a failure of the network. A failure is a short code (`network`, `http_error` with its status, `bad_json`, `bad_shape`, `too_large`, `too_many_rows`, `short_page`, `no_test_split`) and never what the other side said. The parquet file would need a new dependency to read; this needs none.
4. **The scope is the rows whose fix is in JavaScript or TypeScript**, by the extensions of the files that the fix changes (the language that most of them have). The dataset has no column that this relies on.
5. **What it measures:** the rows and their repositories; how many files and lines a fix changes; how many fixes are in one file, and how many are within what a proposal may be today (at most 5 hunks, 2,000 characters a side and 6,000 in all; a hunk is not an edit, so this is a rough measure); how many tests each fix mends and how many must keep passing; the dates; and the licences, the dataset's own from its card and each project's as GitHub reports it (`none` where it finds no licence file, `other` where it cannot name the one it finds).
6. **It has no secret and runs only by hand.** The token of the run is read-only, is in the environment of the last step only, and goes to `api.github.com` alone, to read licences. Install and build, which run code from dependencies, never see it. It does not run on a pull request or on a schedule.

## What it does not do

- **It runs no test of any project and asks no model anything.** Running a real project's tests means installing its dependencies and running its code. That is code that someone else wrote, so it is for the sandbox and not for this machine or a CI runner ([ADR 0007](0007-build-the-sandbox-early.md), [ADR 0054](0054-verifying-a-proposed-change-by-experiment.md) decision 5), with the dependencies in the image and no network; the runner that does it is not built. Until it is, this data can only be measured.
- **It does not decide what may be done with a project's code.** It reads the licence that GitHub reports and prints it. A row of a project with no licence, or one that GitHub cannot name, is not used until a person has looked at it.
- **It does not settle whether the code of an open-source project may go to a free tier** for an evaluation. [ADR 0044](0044-a-providers-terms-for-data.md) stands: a free tier that may read and keep what it is sent holds only synthetic data. That decision is the owner's, it has not been taken, and nothing here sends anything.

## Consequences

- **A new private package, `tests/real-bugs`** (no new third-party dependency; it reads the limits of a proposal from `@codemugs/change-proposal`), and a workflow, `real-bugs-shape.yml`.
- **The description of the dataset used to write this was read from pages as they were weeks earlier** (300 rows, JavaScript 26 and TypeScript 17, MIT). The run prints what it finds, and that is what counts.
- Tested with stand-ins for the three services that it reads (188 tests: pages, retries, every failure code, limits at their edges, rows that are poisoned, what is printed). Then tested against itself: 164 small faults were planted in the code one at a time (a limit moved, a check turned round, a retry taken out, an escape left out), and the tests caught 134 of them the first time. The 30 that were missed showed two real weaknesses, now fixed (a source that gave short pages could have passed as the whole dataset, and a line inside a fix that looked like a file header could have been read as a file) and gaps in the tests, now closed. Faults planted again after that were all caught except two that cannot show with the code as it is (`@` for `@@` at the start of a hunk, and `<= 1` for `=== 1` files) and one unreachable fallback. **Not run against the real source from this machine**, whose network is limited; the real read is the workflow's (see the end).

## Planned (not built)

- The sandbox runner of ADR 0054, then running a real project's tests in it from a given base commit, with the fix and without it, to see that the dataset's own claim (the tests fail before and pass after) holds here.
- A run of the investigation and the proposal on real rows with a real model, once the question of what may go to a free tier is decided, and scored in the same way as the demo shop's.
- Other datasets of real faults (SWE-gen-JS, SWE-smith), by the same rule: fetched when run, never stored, licences read and not assumed.

## What the first run found

Run by hand on GitHub from main on 2026-12-18 (run 50303130609, success). It read the source without a failure. Nothing here was run, built or sent to a model.

- **300 rows, all usable, none cut short.** It matches the stored description of the dataset, which the card puts under MIT.
- **By the language of the fix (the files it changes):** Java 43, Go 40, C 39, PHP 37, Rust 35, other 32, Ruby 30, JavaScript 27, TypeScript 16, C++ 1. The card's own count was JavaScript 26 and TypeScript 17; the difference of one row is how a fix is given a language (by most of the files it changes, here, and not by a label).
- **43 rows in JavaScript or TypeScript, in 8 repositories:** preact 17, axios 6, babel 5, docusaurus 5, vuejs/core 5, immutable-js 2, three.js 2 and prometheus 1. GitHub reports MIT for seven of them and Apache-2.0 for prometheus. **The rows are not spread evenly: 17 of the 43 are one project.** One project's habits would show in any score on this set.
- **The fixes are small.** Files changed: median 1, 90th percentile 3, maximum 8. Lines changed: median 8, 90th percentile 32, maximum 219. **30 of the 43 are in one file, and 39 of 43 are within what a proposal may be today** (a rough measure, as a hunk is not an edit); 30 are both.
- **Tests:** a fix mends between 1 and 4 tests (median 1; none have none). The tests that must keep passing run from 0 to 523 (median 20, 90th percentile 78), so judging one of these means running a real project's suite, which is heavier than the demo shop's and needs its dependencies in the sandbox.
- **Dates:** the bugs were created from 2020-09-19 to 2024-09-13. They are public code from well-known projects, so a model has probably seen these projects, and perhaps these fixes, in its training. A score on them would be a ceiling on what a model can do with code that it has not seen, and not a measure of it. That is a reasoning and not a measurement.

What this changes: the plan above stands, with two additions. A run on this set must report by project as well as in all, and the first thing to try is the 30 rows with a fix in one file. The next piece is still the sandbox runner.
