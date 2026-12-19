import { fixFromEnvironment } from "./live-fix-cli.js";

// Run by hand from the "Fix evaluation" workflow, from main only. The key comes from the environment of
// that one step, and is never printed. The provider, the model's name, the prices and the sandbox's image are not secret.
// The exit code is set and not forced, so that what has been written is written before the process ends.

process.exitCode = await fixFromEnvironment(process.env, {
  out: (text) => {
    console.log(text);
  },
  error: (text) => {
    console.error(text);
  },
});
