import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangedFile } from "@codemugs/change-proposal";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { loadIncidents } from "./catalogue.js";
import type { DetectorName, Finding } from "./detectors.js";
import { applyEdits, invertEdits } from "./edits.js";
import { HarnessError, type Evaluation, type TestOutcome } from "./evaluate.js";
import {
  baselineOf,
  classify,
  localRunner,
  VERIFICATION_OUTCOMES,
  verifyChange,
  type ShopRunner,
} from "./fix-verify.js";
import { materialiseIncident } from "./materialise.js";
import type { Incident } from "./schema.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let incidents: Incident[];

beforeAll(async () => {
  incidents = await loadIncidents();
});

/** What a copy of the shop is like, as the judge sees it: the tests that fail and the detectors that find something. */
function evaluation(failing: readonly string[], detectors: readonly DetectorName[]): Evaluation {
  const findings: Finding[] = detectors.map((detector) => ({ detector, details: {} }));
  return { tests: [], failing, findings, statuses: {} };
}

/** The files of the reference fix: the whole files as they are once the fault's edits are undone. */
async function referenceFiles(incident: Incident): Promise<ChangedFile[]> {
  const directory = await mkdtemp(join(tmpdir(), "reference-fix-"));
  try {
    await materialiseIncident(directory, incident);
    await applyEdits(directory, invertEdits(incident.edits));
    const paths = [...new Set(incident.edits.map((edit) => edit.file))];
    return await Promise.all(
      paths.map(async (path) => ({ path, content: await readFile(join(directory, path), "utf8") })),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The faulty file as it is, which is a change that changes nothing. */
async function faultyFiles(incident: Incident): Promise<ChangedFile[]> {
  const directory = await mkdtemp(join(tmpdir(), "faulty-"));
  try {
    await materialiseIncident(directory, incident);
    const paths = [...new Set(incident.edits.map((edit) => edit.file))];
    return await Promise.all(
      paths.map(async (path) => ({ path, content: await readFile(join(directory, path), "utf8") })),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

describe("the outcomes", () => {
  it("are the four that the shop can come to", () => {
    expect(VERIFICATION_OUTCOMES).toEqual(["fixed", "left_broken", "broke_other", "unrunnable"]);
  });
});

describe("classifying what a change came to", () => {
  const before = evaluation(["a.test.ts > one", "a.test.ts > two"], ["negative-total"]);

  it("calls it fixed when nothing fails and no detector finds anything", () => {
    expect(classify(before, evaluation([], []))).toEqual({
      outcome: "fixed",
      newlyFailing: [],
      stillFailing: [],
      detectorsAfter: [],
    });
  });

  it("calls it left broken when a test that failed still fails, and says which", () => {
    expect(classify(before, evaluation(["a.test.ts > two"], []))).toEqual({
      outcome: "left_broken",
      newlyFailing: [],
      stillFailing: ["a.test.ts > two"],
      detectorsAfter: [],
    });
  });

  it("calls it left broken when the tests pass and the detector still finds the fault", () => {
    expect(classify(before, evaluation([], ["negative-total"]))).toEqual({
      outcome: "left_broken",
      newlyFailing: [],
      stillFailing: [],
      detectorsAfter: ["negative-total"],
    });
  });

  it("calls it left broken when nothing changed", () => {
    expect(classify(before, before).outcome).toBe("left_broken");
  });

  it("calls it broke other when a test that passed before fails now, even if the fault is gone", () => {
    expect(classify(before, evaluation(["b.test.ts > three"], []))).toEqual({
      outcome: "broke_other",
      newlyFailing: ["b.test.ts > three"],
      stillFailing: [],
      detectorsAfter: [],
    });
  });

  it("calls it broke other when a detector that found nothing finds something now", () => {
    expect(classify(before, evaluation([], ["oversold-stock"]))).toEqual({
      outcome: "broke_other",
      newlyFailing: [],
      stillFailing: [],
      detectorsAfter: ["oversold-stock"],
    });
  });

  it("calls it broke other and not left broken when the fault is still there as well", () => {
    const after = evaluation(["a.test.ts > one", "b.test.ts > three"], ["negative-total"]);
    expect(classify(before, after)).toEqual({
      outcome: "broke_other",
      newlyFailing: ["b.test.ts > three"],
      stillFailing: ["a.test.ts > one"],
      detectorsAfter: ["negative-total"],
    });
  });

  it("says each detector once, however many things it found", () => {
    const after = evaluation([], ["negative-total", "negative-total", "negative-total"]);
    expect(classify(before, after).detectorsAfter).toEqual(["negative-total"]);
  });

  it("does not count a detector that already found something as new", () => {
    const twice = evaluation([], ["negative-total", "oversold-stock"]);
    const after = classify(twice, evaluation([], ["negative-total", "oversold-stock"]));
    expect(after.outcome).toBe("left_broken");
    expect(after.detectorsAfter).toEqual(["negative-total", "oversold-stock"]);
  });

  it("is fixed when there was nothing to fix and nothing is broken", () => {
    expect(classify(evaluation([], []), evaluation([], [])).outcome).toBe("fixed");
  });
});

describe("classifying a change after which a test is not there", () => {
  const run = (...tests: [name: string, status: TestOutcome["status"]][]): Evaluation => ({
    tests: tests.map(([name, status]) => ({ file: "a.test.ts", name, status })),
    failing: tests
      .filter(([, status]) => status === "failed")
      .map(([name]) => `a.test.ts > ${name}`),
    findings: [],
    statuses: {},
  });
  const before = run(["works", "passed"], ["fault", "failed"]);

  it("is fixed when each test that ran before passes", () => {
    expect(classify(before, run(["works", "passed"], ["fault", "passed"])).outcome).toBe("fixed");
  });

  it("is not fixed when the test that failed did not run", () => {
    expect(classify(before, run(["works", "passed"]))).toEqual({
      outcome: "left_broken",
      newlyFailing: [],
      stillFailing: ["a.test.ts > fault"],
      detectorsAfter: [],
    });
  });

  it("is not fixed when the test that failed is skipped", () => {
    const after = run(["works", "passed"], ["fault", "skipped"]);
    expect(classify(before, after).outcome).toBe("left_broken");
    expect(classify(before, after).stillFailing).toEqual(["a.test.ts > fault"]);
  });

  it("broke something else when a test that passed is skipped or gone", () => {
    for (const after of [
      run(["works", "skipped"], ["fault", "passed"]),
      run(["fault", "passed"]),
    ]) {
      expect(classify(before, after)).toEqual({
        outcome: "broke_other",
        newlyFailing: ["a.test.ts > works"],
        stillFailing: [],
        detectorsAfter: [],
      });
    }
  });

  it("is not fixed when no test ran at all, though none failed", () => {
    // What a file of tests that ends its own process looks like: one entry, for the file, that passed.
    const after = run(["/somewhere/src/a.test.ts", "passed"]);
    expect(classify(before, after)).toEqual({
      outcome: "broke_other",
      newlyFailing: ["a.test.ts > works"],
      stillFailing: ["a.test.ts > fault"],
      detectorsAfter: [],
    });
  });

  it("counts two tests of one name as two", () => {
    const twice = run(["same", "passed"], ["same", "passed"]);
    expect(classify(twice, run(["same", "passed"])).outcome).toBe("broke_other");
    expect(classify(twice, twice).outcome).toBe("fixed");

    const mixed = run(["same", "passed"], ["same", "failed"]);
    expect(classify(mixed, run(["same", "passed"])).outcome).toBe("left_broken");
    expect(classify(mixed, run(["same", "passed"], ["same", "passed"])).outcome).toBe("fixed");
    // Both gone: the name is said once, as what was broken.
    expect(classify(mixed, run())).toMatchObject({
      outcome: "broke_other",
      newlyFailing: ["a.test.ts > same"],
      stillFailing: [],
    });
  });

  it("says a test once when it fails now and passed before", () => {
    const after = run(["works", "failed"], ["fault", "passed"]);
    expect(classify(before, after).newlyFailing).toEqual(["a.test.ts > works"]);
  });
});

describe("verifying a change with a runner that is a stand-in", () => {
  const incident = (): Incident => {
    const found = incidents.find((one) => one.id === "discount-exceeds-order");
    if (found === undefined) throw new Error("the incident is not in the catalogue");
    return found;
  };
  const before = evaluation(["x > y"], ["negative-total"]);
  const change: ChangedFile[] = [{ path: "src/pricing.ts", content: "export const x = 1;\n" }];

  it("gives the runner a copy that has the fault and the change, and removes it afterwards", async () => {
    let directory = "";
    let seen = { change: "", faultAt: "" };
    const runner: ShopRunner = async (given, seed) => {
      directory = given;
      seen = {
        change: await readFile(join(given, "src/pricing.ts"), "utf8"),
        faultAt: await readFile(join(given, "src/orders.ts"), "utf8"),
      };
      expect(seed).toBe(1);
      return evaluation([], []);
    };
    const verdict = await verifyChange(incident(), change, { before, runner });
    expect(verdict.outcome).toBe("fixed");
    expect(seen.change).toBe("export const x = 1;\n");
    // A file that the change does not touch is the shop's own.
    expect(seen.faultAt).toContain("export class");
    expect(directory).not.toBe("");
    expect(await exists(directory)).toBe(false);
  });

  it("puts the fault into the copy before the change, so that the change is made on the faulty file", async () => {
    const faulty = (await faultyFiles(incident()))[0];
    expect(faulty?.path).toBe("src/pricing.ts");
    let content = "";
    const runner: ShopRunner = async (given) => {
      content = await readFile(join(given, "src/pricing.ts"), "utf8");
      return evaluation([], []);
    };
    await verifyChange(incident(), [], { before, runner });
    // With nothing changed the copy is the faulty one, whole.
    expect(content).toBe(faulty?.content);
  });

  it("passes the seed it was given, and 1 when none was", async () => {
    const seeds: number[] = [];
    const runner: ShopRunner = (_directory, seed) => {
      seeds.push(seed);
      return Promise.resolve(evaluation([], []));
    };
    await verifyChange(incident(), change, { before, runner });
    await verifyChange(incident(), change, { before, runner, seed: 7 });
    expect(seeds).toEqual([1, 7]);
  });

  it("writes a file in a directory of the shop that the copy does not have yet", async () => {
    let content = "";
    const runner: ShopRunner = async (given) => {
      content = await readFile(join(given, "src/deeper/still.ts"), "utf8");
      return evaluation([], []);
    };
    await verifyChange(incident(), [{ path: "src/deeper/still.ts", content: "export {};\n" }], {
      before,
      runner,
    });
    expect(content).toBe("export {};\n");
  });

  it("makes the baseline with the seed it was given, and 1 when none was", async () => {
    const seeds: number[] = [];
    const runner: ShopRunner = (_directory, seed) => {
      seeds.push(seed);
      return Promise.resolve(evaluation([], []));
    };
    await baselineOf(incident(), runner);
    await baselineOf(incident(), runner, 9);
    expect(seeds).toEqual([1, 9]);
  });

  it("makes a directory of its own for each change", async () => {
    const directories: string[] = [];
    const runner: ShopRunner = (given) => {
      directories.push(given);
      return Promise.resolve(evaluation([], []));
    };
    await verifyChange(incident(), change, { before, runner });
    await verifyChange(incident(), change, { before, runner });
    expect(new Set(directories).size).toBe(2);
  });

  it("says unrunnable when the runner could not run the copy, and removes it", async () => {
    let directory = "";
    const runner: ShopRunner = (given) => {
      directory = given;
      return Promise.reject(new HarnessError("run-tests.ts", null, "timed out"));
    };
    const verdict = await verifyChange(incident(), change, { before, runner });
    expect(verdict).toEqual({
      outcome: "unrunnable",
      newlyFailing: [],
      stillFailing: [],
      detectorsAfter: [],
    });
    expect(await exists(directory)).toBe(false);
  });

  it("does not hide a runner that failed for any other reason, and still removes the copy", async () => {
    let directory = "";
    const runner: ShopRunner = (given) => {
      directory = given;
      return Promise.reject(new Error("the machine is out of disk"));
    };
    await expect(verifyChange(incident(), change, { before, runner })).rejects.toThrow(
      "the machine is out of disk",
    );
    expect(await exists(directory)).toBe(false);
  });

  it.each([
    ["a manifest", "package.json"],
    ["a path out of the shop", "../outside.ts"],
    ["a path with a part that goes up", "src/../package.ts"],
    ["a path that goes up after a name", "src/a/../b.ts"],
    ["a path with an empty part", "src/a//b.ts"],
    ["a path that begins at the root", "/etc/passwd"],
    ["a path in another directory", "tests/x.ts"],
    ["an empty path", ""],
  ])("refuses %s as a file of the shop, and runs nothing", async (_name, path) => {
    const run = vi.fn<ShopRunner>(() => Promise.resolve(evaluation([], [])));
    await expect(
      verifyChange(incident(), [{ path, content: "export {};\n" }], { before, runner: run }),
    ).rejects.toThrow(RangeError);
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves what a change may touch to the check of the proposal: a path of the shop is a path, whatever it is called", async () => {
    const run = vi.fn<ShopRunner>(() => Promise.resolve(evaluation([], [])));
    const verdict = await verifyChange(
      incident(),
      [{ path: "src/orders.test.ts", content: "export {};\n" }],
      { before, runner: run },
    );
    expect(verdict.outcome).toBe("fixed");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("writes nothing outside the copy for a path that tries to go out of it", async () => {
    const outside = join(tmpdir(), "outside-the-shop.ts");
    await rm(outside, { force: true });
    const runner: ShopRunner = () => Promise.resolve(evaluation([], []));
    await expect(
      verifyChange(incident(), [{ path: "src/../../outside-the-shop.ts", content: "x" }], {
        before,
        runner,
      }),
    ).rejects.toThrow(RangeError);
    expect(await exists(outside)).toBe(false);
  });
});

describe("verifying on the real shop, with code that this repository wrote", () => {
  it("finds that the faulty copy of every incident fails the shop's tests that witness it, and shows its detector", async () => {
    for (const incident of incidents) {
      const before = await baselineOf(incident, localRunner);
      for (const witness of incident.witness.failingTests) {
        expect(before.failing, incident.id).toContain(witness);
      }
      expect(
        before.findings.map((finding) => finding.detector),
        incident.id,
      ).toContain(incident.symptoms.detector);
    }
  });

  it("calls the reference fix of every incident fixed", async () => {
    for (const incident of incidents) {
      const before = await baselineOf(incident, localRunner);
      const verdict = await verifyChange(incident, await referenceFiles(incident), {
        before,
        runner: localRunner,
      });
      expect(verdict, incident.id).toEqual({
        outcome: "fixed",
        newlyFailing: [],
        stillFailing: [],
        detectorsAfter: [],
      });
    }
  });

  it("calls a change that changes nothing left broken, with the witnesses still failing", async () => {
    for (const incident of incidents) {
      const before = await baselineOf(incident, localRunner);
      const verdict = await verifyChange(incident, await faultyFiles(incident), {
        before,
        runner: localRunner,
      });
      expect(verdict.outcome, incident.id).toBe("left_broken");
      expect(verdict.newlyFailing, incident.id).toEqual([]);
      expect(verdict.stillFailing, incident.id).toEqual(before.failing);
      expect(verdict.detectorsAfter, incident.id).toContain(incident.symptoms.detector);
    }
  });

  it("calls a fix that also breaks something else broke other, though the fault is gone", async () => {
    const incident = incidents.find((one) => one.id === "discount-exceeds-order");
    if (incident === undefined) throw new Error("the incident is not in the catalogue");
    const before = await baselineOf(incident, localRunner);
    const [fixed] = await referenceFiles(incident);
    expect(fixed?.content).toContain("GB: 2000,");
    const change = [
      { path: "src/pricing.ts", content: (fixed?.content ?? "").replace("GB: 2000,", "GB: 2500,") },
    ];
    const verdict = await verifyChange(incident, change, { before, runner: localRunner });
    expect(verdict.outcome).toBe("broke_other");
    expect(verdict.newlyFailing.length).toBeGreaterThan(0);
    // The two witnesses are not among what is newly broken: they pass now.
    for (const witness of incident.witness.failingTests) {
      expect(verdict.newlyFailing).not.toContain(witness);
    }
  });

  it("does not call a change fixed that ends the process of the tests, though none of them fails", async () => {
    const incident = incidents.find((one) => one.id === "discount-exceeds-order");
    if (incident === undefined) throw new Error("the incident is not in the catalogue");
    const before = await baselineOf(incident, localRunner);
    const [fixed] = await referenceFiles(incident);
    // The right fix, and with it a line that ends a test file's process as soon as it loads the module.
    // The traffic is not a test file, so it runs as usual and the detectors find nothing.
    const change = [
      {
        path: "src/pricing.ts",
        content: `if (process.argv[1]?.endsWith(".test.ts")) process.exit(0);\n${fixed?.content ?? ""}`,
      },
    ];
    const verdict = await verifyChange(incident, change, { before, runner: localRunner });
    expect(verdict.detectorsAfter).toEqual([]);
    expect(verdict.outcome).toBe("broke_other");
    expect(verdict.newlyFailing.length).toBeGreaterThan(0);
    for (const witness of incident.witness.failingTests) {
      expect(verdict.stillFailing).toContain(witness);
    }
  });

  it("calls a file that is not code unrunnable", async () => {
    const incident = incidents.find((one) => one.id === "discount-exceeds-order");
    if (incident === undefined) throw new Error("the incident is not in the catalogue");
    const before = await baselineOf(incident, localRunner);
    const [fixed] = await referenceFiles(incident);
    const verdict = await verifyChange(
      incident,
      [{ path: "src/pricing.ts", content: `${fixed?.content ?? ""}\n}}} not code {{{\n` }],
      { before, runner: localRunner },
    );
    expect(verdict.outcome).toBe("unrunnable");
  });

  it("is a different directory from the one the baseline was made in, and leaves nothing behind", async () => {
    const incident = incidents[0];
    if (incident === undefined) throw new Error("no incidents");
    const directories: string[] = [];
    const recording: ShopRunner = (directory, seed) => {
      directories.push(directory);
      return localRunner(directory, seed);
    };
    const before = await baselineOf(incident, recording);
    await verifyChange(incident, await referenceFiles(incident), { before, runner: recording });
    expect(directories).toHaveLength(2);
    expect(directories[0]).not.toBe(directories[1]);
    for (const directory of directories) expect(await exists(directory)).toBe(false);
  });
});
