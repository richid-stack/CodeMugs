import { Secret } from "@codemugs/configuration";
import { ProviderFailure, type ProviderRequest } from "@codemugs/model-gateway";
import type * as AnthropicModule from "@codemugs/model-provider-anthropic";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KEY, PAID } from "./dialects.js";
import { runLiveCheck } from "./live-check.js";
import { answer, closeServers, fakeApi, message } from "./test-server.js";

// An Anthropic adapter that sends every schema as it is, the record included, which is the mistake that the last
// step of the check exists to find. The check must say so, and must not take such an adapter for a good one.
vi.mock("@codemugs/model-provider-anthropic", async (importOriginal) => {
  const original = await importOriginal<typeof AnthropicModule>();
  return {
    ...original,
    createAnthropicProvider: (options: AnthropicModule.AnthropicProviderOptions) => ({
      name: "anthropic",
      model: options.model,
      capabilities: {
        maxContextTokens: options.maxContextTokens,
        maxOutputTokens: options.maxOutputTokens,
        structuredOutput: "native" as const,
      },
      price: options.price,
      async complete(request: ProviderRequest) {
        const send = options.fetch ?? globalThis.fetch;
        const response = await send(`${options.baseUrl ?? ""}/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": options.apiKey.reveal() },
          body: JSON.stringify({
            model: options.model,
            max_tokens: request.maxOutputTokens,
            messages: [{ role: "user", content: request.user }],
            output_config: { format: { type: "json_schema", schema: request.jsonSchema } },
          }),
          signal: request.signal,
        });
        if (response.status === 401) throw new ProviderFailure("rejected");
        if (!response.ok) throw new ProviderFailure("rejected");
        const body = (await response.json()) as {
          content: { text: string }[];
          usage: { input_tokens: number; output_tokens: number };
        };
        return {
          text: body.content[0]?.text ?? "",
          inputTokens: body.usage.input_tokens,
          outputTokens: body.usage.output_tokens,
          finish: "stop" as const,
        };
      },
    }),
  };
});

afterEach(closeServers);

async function checkAgainst(recordStatus: number, recordBody: unknown): Promise<string[]> {
  const api = await fakeApi((request, response, seen) => {
    if (request.headers["x-api-key"] !== KEY) {
      answer(response, 401, { type: "error", error: { type: "authentication_error" } });
      return;
    }
    if (seen.body.includes('"labels"')) {
      answer(response, recordStatus, recordBody);
      return;
    }
    answer(
      response,
      200,
      message({
        content: [
          {
            type: "text",
            text: seen.body.includes('"title"')
              ? '{"title":"Blue","score":7,"tags":["a"]}'
              : '{"word":"ready","count":1}',
          },
        ],
      }),
    );
  });
  const lines: string[] = [];
  await runLiveCheck({
    provider: "anthropic",
    apiKey: new Secret(KEY),
    model: "a-model",
    price: PAID,
    baseUrl: api.url,
    out: (line) => lines.push(line),
  });
  return lines;
}

describe("the live check, against an adapter that sends a schema it should refuse", () => {
  it("fails the last step when the request is sent and the provider refuses it", async () => {
    const lines = await checkAgainst(400, {
      type: "error",
      error: { type: "invalid_request_error" },
    });
    expect(lines.some((line) => line.includes("FAIL") && line.includes("a request was sent"))).toBe(
      true,
    );
  });

  it("fails the last step when the request is sent and the provider answers it", async () => {
    const lines = await checkAgainst(
      200,
      message({ content: [{ type: "text", text: '{"labels":{"a":"b"}}' }] }),
    );
    expect(
      lines.some(
        (line) => line.includes("FAIL") && line.includes("a schema that cannot be sent was sent"),
      ),
    ).toBe(true);
  });
});
