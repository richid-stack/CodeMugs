import { readSettings } from "./config.js";
import { runLiveCheck } from "./live-check.js";

// Run by hand from the "Model provider check" workflow, from main only. The key comes from the
// environment of that one step, and is never printed. The provider, the model's name and the prices are not secret.

const read = readSettings(process.env);
if (!read.ok) {
  console.error(read.error);
  process.exit(2);
}
const { settings } = read;

const result = await runLiveCheck({
  provider: settings.provider,
  apiKey: settings.apiKey,
  model: settings.model,
  price: settings.price,
  capMicros: settings.capMicros,
  ...(settings.structuredOutput === undefined
    ? {}
    : { structuredOutput: settings.structuredOutput }),
  ...(settings.reasoningEffort === undefined ? {} : { reasoningEffort: settings.reasoningEffort }),
  out: (line) => {
    console.log(line);
  },
});
process.exit(result.passed ? 0 : 1);
