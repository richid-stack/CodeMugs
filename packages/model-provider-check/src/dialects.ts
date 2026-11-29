import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProviderPrice } from "@codemugs/model-gateway";
import type { LiveProviderKind } from "./providers.js";
import { answer, completion, message } from "./test-server.js";

// Not built: how a stand-in for each provider's API reads a request and answers it, for the tests of the check.

// Made of pieces, so that no scanner takes it for a key; it is not one.
export const KEY = ["a", "key", "for", "the", "tests", "of", "the", "check", "9876543210"].join(
  "-",
);

export const PAID: ProviderPrice = {
  inputMicrosPerMillionTokens: 15_000_000,
  outputMicrosPerMillionTokens: 75_000_000,
};
export const FREE: ProviderPrice = {
  inputMicrosPerMillionTokens: 0,
  outputMicrosPerMillionTokens: 0,
};

export interface Dialect {
  readonly provider: LiveProviderKind;
  /** How many steps the check has for this provider. */
  readonly steps: number;
  /** The path that a request is sent to. */
  readonly path: string;
  /** What this provider's price is in the tests: a free tier is free. */
  readonly price: ProviderPrice;
  readonly hasKey: (request: IncomingMessage) => boolean;
  readonly refuseKey: (response: ServerResponse) => void;
  /** The names of the properties of the schema that the request asked the answer to have. */
  readonly names: (body: string) => string[];
  readonly limit: (body: string) => number;
  /** A 200 with this text as the answer. */
  readonly text: (response: ServerResponse, text: string) => void;
  /** An answer that stopped because it ran out of the tokens it was allowed. */
  readonly cutOff: (response: ServerResponse, text: string) => void;
  /** A 200 that used this many tokens in and out. */
  readonly used: (
    response: ServerResponse,
    text: string,
    inputTokens: number,
    outputTokens: number,
  ) => void;
  /** A refusal of a request, with this message. */
  readonly refuse: (response: ServerResponse, status: number, said: string) => void;
  /** An error body that says the request ran out of time. */
  readonly timedOut: unknown;
}

function propertiesOf(schema: unknown): string[] {
  const properties = (schema as { properties?: Record<string, unknown> }).properties;
  return properties === undefined ? [] : Object.keys(properties);
}

interface OpenAiBody {
  readonly max_completion_tokens: number;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly response_format: {
    readonly type: string;
    readonly json_schema?: { readonly schema: unknown };
  };
}

const ANTHROPIC: Dialect = {
  provider: "anthropic",
  steps: 5,
  path: "/v1/messages",
  price: PAID,
  hasKey: (request) => request.headers["x-api-key"] === KEY,
  refuseKey: (response) => {
    answer(response, 401, {
      type: "error",
      error: { type: "authentication_error", message: "invalid x-api-key" },
    });
  },
  names: (body) =>
    propertiesOf(
      (JSON.parse(body) as { output_config: { format: { schema: unknown } } }).output_config.format
        .schema,
    ),
  limit: (body) => (JSON.parse(body) as { max_tokens: number }).max_tokens,
  text: (response, text) => {
    answer(response, 200, message({ content: [{ type: "text", text }] }));
  },
  cutOff: (response, text) => {
    answer(
      response,
      200,
      message({ content: [{ type: "text", text }], stop_reason: "max_tokens" }),
    );
  },
  used: (response, text, inputTokens, outputTokens) => {
    answer(
      response,
      200,
      message({
        content: [{ type: "text", text }],
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      }),
    );
  },
  refuse: (response, status, said) => {
    answer(response, status, {
      type: "error",
      error: { type: "invalid_request_error", message: said },
    });
  },
  timedOut: { type: "error", error: { type: "timeout_error", message: "slow" } },
};

function openAi(provider: "groq" | "gemini"): Dialect {
  return {
    provider,
    steps: 4,
    path: "/chat/completions",
    price: FREE,
    hasKey: (request) => request.headers["authorization"] === `Bearer ${KEY}`,
    refuseKey: (response) => {
      answer(response, 401, {
        error: { message: "invalid api key", type: "invalid_request_error" },
      });
    },
    names: (body) => {
      const sent = JSON.parse(body) as OpenAiBody;
      if (sent.response_format.type === "json_schema") {
        return propertiesOf(sent.response_format.json_schema?.schema);
      }
      // JSON mode: the schema is in the instructions, after the line that says so.
      const instructions = sent.messages[0]?.content ?? "";
      const at = instructions.indexOf("JSON Schema:\n");
      return at < 0
        ? []
        : propertiesOf(JSON.parse(instructions.slice(at + "JSON Schema:\n".length)));
    },
    limit: (body) => (JSON.parse(body) as OpenAiBody).max_completion_tokens,
    text: (response, text) => {
      answer(
        response,
        200,
        completion({
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
          ],
        }),
      );
    },
    cutOff: (response, text) => {
      answer(
        response,
        200,
        completion({
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "length" },
          ],
        }),
      );
    },
    used: (response, text, inputTokens, outputTokens) => {
      answer(
        response,
        200,
        completion({
          choices: [
            { index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: inputTokens, completion_tokens: outputTokens },
        }),
      );
    },
    refuse: (response, status, said) => {
      answer(response, status, { error: { message: said, type: "invalid_request_error" } });
    },
    timedOut: { error: { message: "slow", type: "timeout_error" } },
  };
}

export const DIALECTS: readonly Dialect[] = [ANTHROPIC, openAi("groq"), openAi("gemini")];
