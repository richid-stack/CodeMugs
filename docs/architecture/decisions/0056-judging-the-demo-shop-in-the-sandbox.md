# 0056. Judging the demo shop in the sandbox

- **Status:** Accepted for the part built: a runner that puts a copy of the demo shop in the sandbox and judges it there, tested in CI in a hardened container and in gVisor. Step 9c of the roadmap, after [ADR 0054](0054-verifying-a-proposed-change-by-experiment.md), which left it as the thing a live run needs. **It has not been run against a real model, nothing calls it outside its tests, and it does not close release gate 8** (what the sandbox holds is still shown by the sandbox manager's own tests and nothing more).
- **Date:** 2026-12-19

## Context

[ADR 0054](0054-verifying-a-proposed-change-by-experiment.md) judges a proposed change by putting it into a copy of the demo shop and running the shop's tests and a day of its traffic. The runner that exists, `localRunner`, runs the copy as a child process of the process that started it. That is right for the code that this repository wrote and wrong for anything else: code that a model wrote would run next to whatever its parent can reach, API keys included. Invariant 8 says that anything built from outside this repository runs only in the sandbox ([ADR 0007](0007-build-the-sandbox-early.md)). So no run with a real model can be made until a runner exists that does what `localRunner` does inside the sandbox, and gives the same answer.

The analysis of a repository went through the same step ([ADR 0025](0025-analysis-in-the-sandbox.md)): the host stages one directory, runs a fixed command in the sandbox, reads one answer and removes the directory. This follows that pattern, with a different payload.

## Decisions

1. **One directory is staged, with the harness beside the copy and not in it.** The sandbox is shown one directory of the host, read-only, at `/workspace`: `harness/` (the two scripts that already run the shop's tests and send it traffic on this machine, unchanged), `shop/` (the copy being judged) and a `package.json` that says the scripts are modules. A scratch directory of 16 MB in memory is at `/scratch`. Nothing in the copy can name the scripts, and the scripts take the copy's path as an argument. The code that decides the verdict (`detectAll`, the schemas) stays on the host and is not in the directory.
2. **The host only copies bytes.** It does not run, parse or open a path that the copy names. A file is opened without following a link (`O_NOFOLLOW`), anything that is neither a file nor a directory (a link, a pipe, a socket, a device) stops the staging, and the copy is bounded: 2,000 entries, 16 MiB, 16 levels deep. A file that grew after it was measured is refused. Files are made 0644 and directories 0755 whatever the host's umask, because the user of a run is drawn at random ([ADR 0021](0021-a-user-id-of-its-own-for-each-run.md)) and owns nothing. A failure is a fixed sentence with no path in it, and the directory is removed.
3. **The policy is written in the runner, not taken from the caller.** What code that a model wrote may do is not the caller's to decide. `SHOP_SANDBOX`: no network (the shop's traffic runs against a server that the script starts on the container's own loopback, which the sandbox has and nothing else), 1 cpu, 1,024 MB of memory, 1,000 processes (gVisor counts tasks, and the analysis needed as many), 150 seconds, 4 MiB of output (the shop prints about 60 KB for a day of traffic), no environment and no credentials. The caller chooses the image (pinned by digest), the driver and the **weakest isolation that it accepts, with no default**. A caller may lower a limit (a test does, to see a loop stopped in seconds) and may not raise one: a value above the one written here is a `RangeError` when the runner is made. A value below what the sandbox manager's policy accepts is refused by it, and the runner says nothing of why.
4. **The tests and the traffic run at once, each in a container of its own.** They are independent, and a copy that loops in one does not hide what the other shows. The time limit is above the 120 seconds that a script was given on this machine, and stops a copy that loops with everything that it started, which a process limit on the host did not do (a test that Node started for it was not stopped).
5. **Two kinds of failure, never mixed.**
   - What the **copy** did is a `HarnessError`, which `verifyChange` reads as `unrunnable`: it ran out of time, memory or output, ended with anything but 0, printed a last line that is not JSON, or printed an answer that the schema rejects. The sentence is fixed for each, and **nothing that the run printed is ever in an error** (a test puts a secret, a home path and a forged annotation in the output and looks for them).
   - What the **host** could not do is a `ShopSandboxError` with a code: `sandbox_unavailable`, `sandbox_too_weak`, `sandbox_failed`, `staging_failed`, `cleanup_failed`. It is never read as a verdict on a change and `verifyChange` does not catch it. When both happen, the host's failure is the one reported, so a broken sandbox is not read as a bad change; and a working copy that could not be removed is reported even when something else failed first, because the directory holds a copy of what was judged.
6. **What comes out is untrusted and read in one place.** The last line of each script's output is parsed and checked against a strict schema with a size cap on every field and on the number of tests and events. The findings are computed on the host by the detectors of this package from the events, not taken from the copy.
7. **The answer is the one that `evaluateShop` gives.** The tests compare it with the local run, field by field, for the shop as it is and for the faults of the catalogue.

## What the tests show

Locally there is no container daemon, so a stand-in driver runs the same scripts on the staged directory with this machine's Node, and shows that the runner builds the same `Evaluation` as `evaluateShop` for the shop as it is and for the first two faults of the catalogue. It also covers each failure of decision 5, the order in which they are reported, the policy that is asked of the manager, a seed that is not a whole number, a sandbox that is unavailable, too weak or that fails, a copy with a link in it, and a cleanup that fails (75 tests in five files, with 21 more that need a container daemon and are skipped here).

In CI, on a hosted runner, the same tests run in a real hardened container and in gVisor, against the pinned Node 22.23.4 image (20 tests, run once each way for this record). In **both** runtimes:

- the shop as it is, and the first three faults of the catalogue, are judged exactly as on this machine;
- nothing is left behind after a judgement: no directory, no container with the label;
- a copy that tries what a model's change might try is **held**: a request to a public site fails; a write into its own source fails; the host's environment variable is not there; a file of the host is not there; a loop is stopped at the limit (12 seconds in the test) with everything that it started; five megabytes of output are stopped as too much; a memory hog is stopped. Each time the run is judged as the clean shop is, or is `unrunnable` with the fixed sentence. For the two that read or write, a control shows that **the same code does what it says on this machine** (the local run cannot judge the copy, because the code throws at load).
- judging the clean shop took about 3.4 seconds in the hardened container and 8.1 seconds in gVisor, including staging and two container starts (one run each, on one hosted runner; not a benchmark).

A planted-fault check on the two new files (115 changes to the policy, the staging, the order of failures, the schemas and the verdict) found 98 caught at first and 17 not. For those 17, tests were added (the script that a rejection names, the cap on each field of an answer, relative paths, the byte limit exactly, and a race in which the listing says file and the open finds a link or a file that has grown, done with the file system's calls replaced), and 12 of them are now caught. Writing the rule that a limit is lowered and not raised came after that check, and 10 changes to it were all caught. The other 5 of the 17 cannot change a result: a rejected run is always one of the two errors of the runner, so an `Error` cast is the same; the cap of a million events is above what the manager's largest output limit (16 MiB) can hold; `resolve` of a path that `readdir` resolves itself; a second check that a file is a file after it was opened without following links; and the order in which a directory is read.

**This shows that the runner works in each runtime and that code that was written to try those things is held. It does not measure isolation**, which stays the sandbox manager's to show (release gate 8 is not started). A model's change can try things that these tests did not think of.

## Limits

- **It contains the copy; it does not make the answer tamper-proof.** The traffic script imports the shop into its own process, so a change can print the last line that the host reads, or change what the shop says about itself. A judgement by the shop's own tests and telemetry has this limit with any runner. A way to remove it is to run the shop as a process of its own and have a separate process drive it and print the answer; that is not done.
- **Not run against a real model.** `change-proposal` and the verification harness have not met one, and nothing outside the tests calls this runner. Whether any real model proposes changes that pass is not known.
- **A change judged `fixed` still passes only this shop's tests and one day (one seed) of its traffic.**
- **The image is chosen by the caller and has to hold Node 22.18 or later** (the scripts are TypeScript run by Node). The test image is pinned by digest in CI. How the image is renewed is not decided (the roadmap lists renewing the pinned versions on a schedule), and how a process that is itself in a container reaches a sandbox is [open question 18](../open-questions.md).
- Nothing paid, nothing on customer code, and the failover between drivers is not exercised.

## Consequences

- **`tests/demo-incidents` depends on `@codemugs/sandbox-manager`.** It is a private package of tests and a harness, and nothing that ships depends on it.
- **A hang costs the time limit of the run (150 seconds), not the two minutes of the host.** A test that wants to see it uses a lower limit.
- **A judgement is seconds, not tenths of a second.** For a live run of a few cases that is fine; for many candidates per case and several seeds it adds up, and the tests and the traffic already run at once.
- **CI takes longer:** the real-sandbox tests of this runner took about 190 seconds in the run recorded above, in the job that already runs the rest of the tests.

## Planned (not built)

- **A live run on the two free tiers, with this runner**, on the demo shop's synthetic data only, by hand and recorded, in a workflow of its own. Built since: [ADR 0057](0057-running-a-models-fixes-live-in-the-sandbox.md); not yet run.
- Several candidate changes for a case, judged in turn, and more than one seed.
- Judging a real bug from the public dataset of [ADR 0055](0055-reading-real-bugs-from-a-public-dataset.md) in the sandbox. That needs its own image and a decision about sending an open-source project's code (not a customer's) to a free tier, which [ADR 0044](0044-a-providers-terms-for-data.md) does not allow today and which has not been decided.
- Removing the tamper limit above.
