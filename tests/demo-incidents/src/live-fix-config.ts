import { IMAGE_BY_DIGEST } from "@codemugs/sandbox-manager";
import { readEvaluationSettings, type EvaluationSettings } from "./live-diagnosis-config.js";

/**
 * What the fix evaluation is told, from the environment of the step that runs it: everything that the
 * diagnosis evaluation is told (`readEvaluationSettings`) and two settings of the sandbox that judges the
 * changes. A message names a variable and never a value, because a value can be the key.
 *
 * - `CODEMUGS_SANDBOX_IMAGE`: the image that the changes are judged in, pinned by digest
 *   (`name@sha256:<64 hexadecimal digits>`). It has to have Node 22.18 or later. There is no default: what
 *   code that a model wrote runs in is chosen by whoever starts the run.
 * - `CODEMUGS_SANDBOX_DRIVER`: `gvisor` (the default) or `docker`, a hardened container. This is also the
 *   weakest isolation that the run accepts: a run that asks for gVisor does not fall back to a container.
 */

export const SANDBOX_DRIVERS = ["gvisor", "docker"] as const;
export type SandboxDriverName = (typeof SANDBOX_DRIVERS)[number];

export interface FixSettings extends EvaluationSettings {
  readonly image: string;
  readonly sandbox: SandboxDriverName;
}

export type FixSettingsResult =
  | { readonly ok: true; readonly settings: FixSettings }
  | { readonly ok: false; readonly error: string };

export function readFixSettings(
  env: Readonly<Record<string, string | undefined>>,
): FixSettingsResult {
  const read = readEvaluationSettings(env);
  if (!read.ok) return read;

  const image = env["CODEMUGS_SANDBOX_IMAGE"] ?? "";
  if (!IMAGE_BY_DIGEST.test(image)) {
    return {
      ok: false,
      error:
        "CODEMUGS_SANDBOX_IMAGE is not an image pinned by digest (name@sha256:<64 hex digits>)",
    };
  }

  const driver = env["CODEMUGS_SANDBOX_DRIVER"] ?? "";
  const sandbox = driver === "" ? "gvisor" : SANDBOX_DRIVERS.find((name) => name === driver);
  if (sandbox === undefined) {
    return { ok: false, error: "CODEMUGS_SANDBOX_DRIVER is not gvisor or docker" };
  }

  return { ok: true, settings: { ...read.settings, image, sandbox } };
}
