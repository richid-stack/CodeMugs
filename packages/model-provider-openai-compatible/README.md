# @codemugs/model-provider-openai-compatible

An adapter, behind the [model gateway](../model-gateway/README.md), for any provider that speaks the **OpenAI chat completions API**. It has settings for **Groq** and for the **Gemini API**, both of which have free tiers, and takes any other endpoint of that kind (OpenAI, OpenRouter, a model run on one's own machine) by its address.

**Status:** Phase 1 · Foundation, step 8, part seven ([ADR 0045](../../docs/architecture/decisions/0045-an-adapter-for-openai-compatible-endpoints.md)). Written against the providers' documentation and tested against a stand-in server on this machine, and then **run against the real APIs on 2026-11-29** by the live check ([ADR 0046](../../docs/architecture/decisions/0046-one-live-check-for-every-provider.md), decision 8): against Groq (`openai/gpt-oss-20b`) the request is accepted and the answers fit their schemas; against the Gemini API (`gemini-flash-lite-latest`) the request is accepted and a plain answer fits, and a cut-short answer is reported as cut short; and, with the schema handed over (the Gemini preset's default), all four steps pass; its `json_object` mode did not hold a model to JSON. **Only synthetic text has been sent**, and the free tiers' own limits are all that holds them back.

## Use

```ts
import { Secret } from "@codemugs/configuration";
import { createModelGateway } from "@codemugs/model-gateway";
import { createGroqProvider } from "@codemugs/model-provider-openai-compatible";

const groq = createGroqProvider({
  apiKey: new Secret(process.env.CODEMUGS_GROQ_API_KEY ?? ""),
  model: "<the model's name, as Groq spells it>",
  // A free tier is 0 and 0, said on purpose: the budgets then never limit it, and the provider's own
  // rate limits do. For a paid model, take both numbers from the price list.
  price: { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 },
  maxContextTokens: 128_000,
  maxOutputTokens: 4_000,
  // Required, no default (ADR 0044). A free tier may let the provider read what it is sent, so it is
  // given no data: `[]` is instructions only, `["platform_metadata"]` is the platform's own synthetic text.
  dataClasses: [],
});

const gateway = createModelGateway({ providers: [groq], policy, budget });
```

`createGeminiProvider` is the same, at the Gemini API's compatible address. `createOpenAiCompatibleProvider` takes any address (`baseUrl`, required; `https`, or `http` on this machine).

## What it does, and does not

- **One request, one answer.** No retry, failover, accounting or policy: the gateway does those. The transport is shared with the Anthropic adapter ([`@codemugs/model-provider-http`](../model-provider-http/README.md)): no redirect is followed, an answer is read up to 4 MiB, and what the provider said is never kept: an error is a kind or a fixed sentence.
- **Two ways to ask for JSON.** `json_object` (the default) asks for a JSON object and puts the schema in the instructions, which is what providers with a JSON mode have in common; `json_schema` hands the schema to the provider as `response_format`, for a model that is known to take it. The gateway checks the answer against the schema in either case.
- **The price, the data classes and the address are required**, never guessed.
- **Thinking is taken off, and counted.** A model that reasons between `<think>` and `</think>` at the start of its answer has that block removed, once, and nothing else. The tokens that it spent thinking are billed as output, and some providers (the Gemini API) count them only in the total, so the output is the larger of `completion_tokens` and `total_tokens` less `prompt_tokens`.
- **`reasoningEffort`** (`none`, `minimal`, `low`, `medium`, `high`) is sent as `reasoning_effort` only when it is set. Not every model takes it, so it is a setting and not a default.
- **Every failure is one of four kinds**, by whether it can have been billed. A 500 that does not say what it was is counted as a timeout, because it cannot be ruled out.
- The key is a `Secret`, stays in a closure, and is a header and nothing else.

## Free tiers

A free tier is free because of what the provider may do with what it is sent. Read on 2026-11-28 ([ADR 0044](../../docs/architecture/decisions/0044-a-providers-terms-for-data.md)): the Gemini API's unpaid services may use the content to improve products, may have people read it, and say not to send sensitive, confidential or personal information; Groq does not retain prompts and outputs by default but keeps logs for up to 30 days. So a deployment gives a free tier **no data**, only synthetic text, and the gateway enforces it: a class that a provider does not list is never sent to it, not even when another provider fails. These are the providers' words on a day, not legal advice.

## Not built

Strict structured outputs, function calling, streaming, a cache, anything that one provider alone has, and reading the key from the environment.

## Tests

`pnpm --filter @codemugs/model-provider-openai-compatible test`. No database and no network: the tests talk to a server that they start on 127.0.0.1.
