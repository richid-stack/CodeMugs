import { readEvaluationSettings } from "./live-diagnosis-config.js";
import { runLiveDiagnosis, UnknownIncident } from "./live-diagnosis.js";

// Run by hand from the "Diagnosis evaluation" workflow, from main only. The key comes from the
// environment of that one step, and is never printed. The provider, the model's name and the prices are not secret.

const read = readEvaluationSettings(process.env);
if (!read.ok) {
  console.error(read.error);
  process.exit(2);
}

try {
  const result = await runLiveDiagnosis({
    ...read.settings,
    out: (text) => {
      console.log(text);
    },
  });
  // A run in which no case was answered measured nothing (a key that is not valid, a model that does not exist).
  process.exit(result.answered ? 0 : 1);
} catch (error) {
  console.error(
    error instanceof UnknownIncident
      ? "CODEMUGS_EVALUATION_INCIDENTS names an incident that does not exist"
      : "the evaluation could not be run",
  );
  process.exit(2);
}
