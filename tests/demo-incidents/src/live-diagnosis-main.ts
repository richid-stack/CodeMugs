import { evaluateFromEnvironment } from "./live-diagnosis-cli.js";

// Run by hand from the "Diagnosis evaluation" workflow, from main only. The key comes from the
// environment of that one step, and is never printed. The provider, the model's name and the prices are not secret.
// The exit code is set and not forced, so that what has been written is written before the process ends.

process.exitCode = await evaluateFromEnvironment(process.env, {
  out: (text) => {
    console.log(text);
  },
  error: (text) => {
    console.error(text);
  },
});
