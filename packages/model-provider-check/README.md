# @codemugs/model-provider-check

A check, run by hand, of a model provider's **real** API: does the provider accept what the adapter sends, and does what it answers have the shape that the adapter reads? It is for the three providers that exist: Anthropic, Groq and the Gemini API.

**Status:** Phase 1 · Foundation, step 8, part eight ([ADR 0046](../../docs/architecture/decisions/0046-one-live-check-for-every-provider.md)). Tested against stand-in servers on this machine that speak each provider's dialect, and **run by hand against Groq and the Gemini API on 2026-11-29** (what it showed is in ADR 0046, decision 8). **Not run against Anthropic**: there is no key for it.

## What it asks

The same steps of every provider, through the [model gateway](../model-gateway/README.md), with **synthetic text only**:

1. A key that is not valid is turned away (`rejected`, free).
2. A call gets an answer that fits its schema.
3. A schema with constraints and a list is accepted, and the answer fits.
4. An answer cut short is reported as cut short (`output_truncated`).
5. **Anthropic only:** a schema that cannot be sent as it means is refused before anything is sent. (Only that adapter converts a schema.)

It prints yes or no for each step and the short code of a failure, **never the key**. When the provider refuses a request it also prints what the provider said, cut to 600 characters and with the key taken out; that is safe because the text sent is the check's own, and it is how a mistake in a request is found. The check stops at a cap of its own (20 cents by default), which holds for a paid model; a free tier costs nothing and is held back by the provider's own limits.

## Running it

From the `Model provider check` workflow (`.github/workflows/model-provider-check.yml`), by hand and **from `main` only**. Never on a pull request or a schedule. It needs, in a GitHub environment named `model-provider` that accepts runs of `main` alone, a secret for the provider that is checked:

| Provider    | Secret                       |
| ----------- | ---------------------------- |
| `groq`      | `CODEMUGS_GROQ_API_KEY`      |
| `gemini`    | `CODEMUGS_GEMINI_API_KEY`    |
| `anthropic` | `CODEMUGS_ANTHROPIC_API_KEY` |

Each provider has a step of its own, with only its own key in its environment. The model's name is an input and has no default.

**A free tier is checked as a free tier.** The price is `0` and `0`, and the provider is given no classes of data (the check sends only its own synthetic text; `makeLiveProvider` can be told others, which only the diagnosis evaluation does, for the demo shop's data, [ADR 0051](../../docs/architecture/decisions/0051-running-the-diagnosis-evaluation-on-a-real-provider.md)); the key must be one on a free plan. For the Gemini API that is a project with billing switched off, which keeps it on the unpaid terms ([ADR 0044](../../docs/architecture/decisions/0044-a-providers-terms-for-data.md)).

Locally, `node dist/main.js` reads `CODEMUGS_MODEL_PROVIDER`, `CODEMUGS_MODEL_API_KEY`, `CODEMUGS_MODEL_NAME` and, optionally, `CODEMUGS_MODEL_INPUT_MICROS_PER_MILLION`, `CODEMUGS_MODEL_OUTPUT_MICROS_PER_MILLION`, `CODEMUGS_MODEL_CHECK_CAP_MICROS` and `CODEMUGS_MODEL_STRUCTURED_OUTPUT` (`json_object` or `json_schema`) and `CODEMUGS_MODEL_REASONING_EFFORT` (`none`, `minimal`, `low`, `medium` or `high`), the last two for Groq and Gemini. A message about a setting names the variable and never its value. Nothing in the platform calls the check.

## Tests

`pnpm --filter @codemugs/model-provider-check test`. No database and no network: the tests talk to a server that they start on 127.0.0.1.
