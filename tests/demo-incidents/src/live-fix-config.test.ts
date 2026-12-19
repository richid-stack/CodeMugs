import { describe, expect, it } from "vitest";
import { readFixSettings } from "./live-fix-config.js";

// Made of pieces, so that no scanner takes it for a key; it is not one.
const KEY = ["a", "key", "for", "the", "tests", "of", "the", "fix", "settings", "8642086420"].join(
  "-",
);
const IMAGE = `docker.io/library/node@sha256:${"b".repeat(64)}`;

const ENV = {
  CODEMUGS_MODEL_PROVIDER: "groq",
  CODEMUGS_MODEL_API_KEY: KEY,
  CODEMUGS_MODEL_NAME: "a-model",
  CODEMUGS_SANDBOX_IMAGE: IMAGE,
};

describe("the settings of the fix evaluation", () => {
  it("are the evaluation's and the sandbox's, with gVisor if none is named", () => {
    const read = readFixSettings({ ...ENV, CODEMUGS_EVALUATION_PAUSE_SECONDS: "4" });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.settings.image).toBe(IMAGE);
    expect(read.settings.sandbox).toBe("gvisor");
    expect(read.settings.pauseMs).toBe(4_000);
    expect(read.settings.provider).toBe("groq");
  });

  it.each(["gvisor", "docker"])("take %s as the driver", (driver) => {
    const read = readFixSettings({ ...ENV, CODEMUGS_SANDBOX_DRIVER: driver });
    expect(read.ok && read.settings.sandbox).toBe(driver);
  });

  it.each(["runc", "GVISOR", "docker ", "microvm", "none"])(
    "refuse %j as a driver, naming the variable",
    (driver) => {
      const read = readFixSettings({ ...ENV, CODEMUGS_SANDBOX_DRIVER: driver });
      expect(read).toEqual({
        ok: false,
        error: "CODEMUGS_SANDBOX_DRIVER is not gvisor or docker",
      });
    },
  );

  it.each([
    ["no image", undefined],
    ["an empty image", ""],
    ["a tag", "docker.io/library/node:22"],
    ["latest", "node:latest"],
    ["a short digest", `node@sha256:${"a".repeat(63)}`],
    ["a digest with capitals", `node@sha256:${"A".repeat(64)}`],
    ["an option", `--privileged@sha256:${"a".repeat(64)}`],
    ["a space", `node @sha256:${"a".repeat(64)}`],
  ])("refuse %s as the image, and say nothing of its value", (_name, image) => {
    const read = readFixSettings({ ...ENV, CODEMUGS_SANDBOX_IMAGE: image });
    expect(read).toEqual({
      ok: false,
      error:
        "CODEMUGS_SANDBOX_IMAGE is not an image pinned by digest (name@sha256:<64 hex digits>)",
    });
  });

  it("refuse what the evaluation refuses, first, and never say the key", () => {
    const read = readFixSettings({ ...ENV, CODEMUGS_EVALUATION_PAUSE_SECONDS: "-1" });
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toContain("CODEMUGS_EVALUATION_PAUSE_SECONDS");
    expect(read.error).not.toContain(KEY);
    const none = readFixSettings({ CODEMUGS_SANDBOX_IMAGE: IMAGE });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).not.toContain("SANDBOX");
  });
});
