import { describe, expect, it } from "vitest";
import { isProtectedPath } from "./protected.js";

describe("isProtectedPath", () => {
  it.each([
    "src/orders.ts",
    "src/orders/create.ts",
    "src/a.js",
    "lib/b.mjs",
    "app/c.py",
    "cmd/main.go",
    "src/lib.rs",
    "src/Orders.java",
    "src/config.ts",
    "src/latest.ts",
    "src/contest.ts",
    "src/attestation.ts",
    "src/arc.ts",
    "src/specification.ts",
    "src/types.d.ts",
    "src/testimonial.ts",
    "src/app.config.service.ts",
  ])("lets a change touch %s", (path) => {
    expect(isProtectedPath(path)).toBe(false);
  });

  it.each([
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".go",
    ".rs",
    ".java",
    ".kt",
    ".rb",
    ".php",
    ".cs",
  ])("takes a file of source that ends in %s", (extension) => {
    expect(isProtectedPath(`src/orders${extension}`)).toBe(false);
    expect(isProtectedPath(`src/orders${extension.toUpperCase()}`)).toBe(false);
  });

  it.each([
    ["a test", "src/orders.test.ts"],
    ["a spec", "src/orders.spec.js"],
    ["a python test", "app/test_orders.py"],
    ["a python test, the other way", "app/orders_test.py"],
    ["a go test", "pkg/orders_test.go"],
    ["a test helper", "src/test-utils.ts"],
    ["a spec file", "src/spec.ts"],
    ["a file of specs", "src/specs.ts"],
    ["a file of tests", "src/tests.ts"],
    ["a file of tests in a name", "src/my-tests.ts"],
    ["a tool's setup", "vitest.config.ts"],
    ["a tool's setup, deeper", "web/next.config.js"],
    ["a dot file", "src/.eslintrc.cjs"],
    ["a dot file of code", ".mocharc.js"],
    ["a python setup", "setup.py"],
    ["a python test setup", "app/conftest.py"],
    ["a python task runner", "noxfile.py"],
    ["a task runner", "gulpfile.js"],
    ["another task runner", "Gruntfile.js"],
    ["a build script of rust", "build.rs"],
    ["a manifest", "package.json"],
    ["a lock file", "pnpm-lock.yaml"],
    ["a config of data", "src/settings.yml"],
    ["a file with no extension", "src/Makefile"],
    ["a file of shell", "scripts/deploy.sh"],
    ["a file of markup", "src/page.html"],
    ["a file whose only extension is a dot", "src/orders."],
  ])("never lets a change touch %s", (_what, path) => {
    expect(isProtectedPath(path)).toBe(true);
  });

  it.each([
    "test",
    "tests",
    "__tests__",
    "__mocks__",
    "__fixtures__",
    "__snapshots__",
    "spec",
    "specs",
    "e2e",
    "fixtures",
    "testdata",
    ".github",
    ".gitlab",
    ".circleci",
    ".husky",
    ".git",
    "node_modules",
    "vendor",
    "dist",
    "coverage",
  ])("never lets a change touch a file in a directory called %s, at any depth", (directory) => {
    expect(isProtectedPath(`${directory}/orders.ts`)).toBe(true);
    expect(isProtectedPath(`src/${directory}/deep/orders.ts`)).toBe(true);
    expect(isProtectedPath(`src/${directory.toUpperCase()}/orders.ts`)).toBe(true);
  });

  it("looks at the directories and not at a file's own name for them", () => {
    // `test` as the name of a source file's directory is a directory; as a part of a file's name it is not.
    expect(isProtectedPath("src/testing-library/x.ts")).toBe(false);
    expect(isProtectedPath("src/test/x.ts")).toBe(true);
  });

  it("compares names in lower case, so that capitals are no way round it", () => {
    expect(isProtectedPath("src/Orders.TEST.ts")).toBe(true);
    expect(isProtectedPath("Vitest.Config.ts")).toBe(true);
    expect(isProtectedPath("src/Tests/helpers.ts")).toBe(true);
  });
});
