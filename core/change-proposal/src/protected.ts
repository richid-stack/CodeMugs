/**
 * Source files that a proposal may change, by what they are called. Everything else (data, markup,
 * manifests, lockfiles, scripts of a shell, images) is not a file that this changes.
 */
const CODE_EXTENSIONS: ReadonlySet<string> = new Set([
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
]);

/** A directory with one of these names, at any depth, holds what a change is not allowed to touch. */
const PROTECTED_DIRECTORIES: ReadonlySet<string> = new Set([
  // What tests the change.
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
  // What builds, checks and ships it.
  ".github",
  ".gitlab",
  ".circleci",
  ".husky",
  ".git",
  // What is not the project's own.
  "node_modules",
  "vendor",
  "dist",
  "coverage",
]);

/** Files that set up how tests or builds run, whatever their extension. */
const PROTECTED_NAMES: ReadonlySet<string> = new Set([
  "conftest.py",
  "setup.py",
  "noxfile.py",
  "gulpfile.js",
  "gruntfile.js",
  "build.rs",
]);

/** `orders.test.ts`, `orders.spec.js`, `test_orders.py`, `orders_test.go`, `test-utils.ts`: a word of its own in the name. */
const TEST_NAME = /(^|[._-])(test|tests|spec|specs)([._-]|$)/;

/** `vitest.config.ts`, `next.config.js`: how a tool is set up. */
const CONFIG_NAME = /\.config\.[a-z]+$/;

/**
 * Whether a change may never touch this file, whatever a caller asks for. It is a floor under the
 * caller's choice of files and not a choice: what decides whether a change is good is the tests, the
 * builds and the pipeline around it, and a change that can edit them can pass them (invariants 4 and 5).
 * It is not a list of everything that is risky. A file that is not on it is not thereby safe to change.
 *
 * The path is the relative one of a source file, with `/` between names. The names are compared in
 * lower case, so that a folder called `Tests` is no way round it.
 */
export function isProtectedPath(path: string): boolean {
  const parts = path.toLowerCase().split("/");
  const name = parts[parts.length - 1] ?? "";
  if (parts.slice(0, -1).some((directory) => PROTECTED_DIRECTORIES.has(directory))) return true;
  // A dot file is configuration: `.env`, `.eslintrc.cjs`, `.mocharc.js`.
  if (name.startsWith(".")) return true;
  if (PROTECTED_NAMES.has(name)) return true;
  if (TEST_NAME.test(name) || CONFIG_NAME.test(name)) return true;
  const dot = name.lastIndexOf(".");
  return !CODE_EXTENSIONS.has(dot === -1 ? "" : name.slice(dot));
}
