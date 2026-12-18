# real-bugs

**Status:** Implemented; run once against the real source on 2026-12-18 · Step 9c of the [roadmap](../../docs/engineering/roadmap.md) · [ADR 0055](../../docs/architecture/decisions/0055-reading-real-bugs-from-a-public-dataset.md)

Reads the shape of a public dataset of real software bugs (SWE-bench Multilingual) and prints what is in it. It exists so that the next measurements of the platform are made on real code and not only on the demo shop's five faults, and so that what is in the data is known before anything is built on it.

**It reads and counts. It never runs, builds or sends to a model anything that is in the data, and it stores nothing.** The data is fetched when the workflow runs and let go. No file of it is committed, uploaded or cached, because the code in each row belongs to its project and its licence, not to this repository.

## What it prints

- how many rows were read and how many could be used (a row that does not fit, or in which a measured field was cut short by the source, is counted, with the names of the fields that were wrong);
- usable rows by the language of the fix;
- for the rows whose fix is in JavaScript or TypeScript: the repositories, each with the licence that GitHub reports for it (`none` only for a repository that can be read; `unknown` when it cannot); how many files and lines a fix changes; how many fixes are in one file and how many are within what a proposal may be today ([ADR 0053](../../docs/architecture/decisions/0053-checking-a-change-before-it-is-applied.md); a rough measure); how many tests each fix mends; the dates; and the licence that the dataset says it has.

Only numbers, names of the form `owner/name`, SPDX licence ids and names of languages from a fixed list are printed. Everything else in a row is untrusted text and is never repeated.

## Running it

By hand, from GitHub: **Actions → Real bugs shape → Run workflow**. It needs no secret. The summary is in the log of the run, in an annotation of the run and on its summary page. It is not run on a schedule or on a pull request.

```bash
pnpm --filter "@codemugs/real-bugs..." build
node tests/real-bugs/dist/main.js     # needs the network; GITHUB_TOKEN is optional and only raises GitHub's limit
pnpm --filter @codemugs/real-bugs test
```

## What it does not do

- It runs no test of any project. That is code that someone else wrote and needs the sandbox, with the dependencies in the image and no network. The runner for that is not built ([ADR 0054](../../docs/architecture/decisions/0054-verifying-a-proposed-change-by-experiment.md)).
- It does not decide what may be done with a project's code. It prints the licence that GitHub reports. Whether the code of an open-source project may go to a free tier for an evaluation has not been decided ([ADR 0044](../../docs/architecture/decisions/0044-a-providers-terms-for-data.md) stands), and nothing here sends anything.
- It has been tested with stand-ins for the network and run once against the real source (what that showed is at the end of the ADR).
