import { describe, expect, test } from "bun:test";
import { parseConfig } from "../src/config.ts";
import { silentLogger } from "../src/logger.ts";
import type { Fetch } from "../src/router.ts";
import { createGateway } from "../src/server.ts";

interface CompletionBody {
  choices: Array<{
    finish_reason: string | null;
    message: {
      content: string | null;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    };
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
  };
}

interface ErrorBody {
  error: { message: string; type: string; code?: string; param?: string };
}

function gatewayFor(providerYaml: string, target: string, fetchFn: Fetch) {
  const config = parseConfig(`
providers:
${providerYaml}
routes:
  test: [${target}]
`);
  return createGateway(config, { fetch: fetchFn, logger: silentLogger });
}

function completionRequest(body: Record<string, unknown>): Request {
  return new Request("http://gateway.test/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "test",
      messages: [{ role: "user", content: "Weather in Athens?" }],
      ...body,
    }),
  });
}

describe("Anthropic adapter", () => {
  test("translates requests, tool calls, responses, and usage", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(
      `  anthropic:
    type: anthropic
    api_key: ant-secret
    base_url: https://anthropic.test/v1`,
      "anthropic/claude-test",
      async (request) => {
        expect(request.url).toBe("https://anthropic.test/v1/messages");
        expect(request.headers.get("x-api-key")).toBe("ant-secret");
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return Response.json({
          id: "msg_1",
          type: "message",
          model: "claude-test",
          content: [
            { type: "text", text: "I'll check." },
            { type: "tool_use", id: "tool_1", name: "weather", input: { city: "Athens" } },
          ],
          stop_reason: "tool_use",
          usage: { input_tokens: 12, output_tokens: 7 },
        });
      },
    );

    const response = await gateway.fetch(
      completionRequest({
        max_tokens: 100,
        tools: [
          {
            type: "function",
            function: {
              name: "weather",
              description: "Get weather",
              parameters: { type: "object", properties: { city: { type: "string" } } },
            },
          },
        ],
      }),
    );
    const body = (await response.json()) as CompletionBody & ErrorBody;

    expect(upstreamBody?.model).toBe("claude-test");
    expect(upstreamBody?.max_tokens).toBe(100);
    expect(body.choices[0]?.finish_reason).toBe("tool_calls");
    expect(body.choices[0]?.message.tool_calls?.[0]?.function.arguments).toBe('{"city":"Athens"}');
    expect(body.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 7,
      total_tokens: 19,
      prompt_tokens_details: { cached_tokens: 0 },
    });
  });

  test("translates Anthropic SSE into OpenAI chunks", async () => {
    const gateway = gatewayFor(
      `  anthropic:
    type: anthropic
    api_key: ant-secret
    base_url: https://anthropic.test/v1`,
      "anthropic/claude-test",
      async () =>
        new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-test","usage":{"input_tokens":2}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const response = await gateway.fetch(completionRequest({ stream: true }));
    const stream = await response.text();
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(stream).toContain('"content":"Hello"');
    expect(stream).toContain('"finish_reason":"stop"');
    expect(stream).toEndWith("data: [DONE]\n\n");
  });
});

describe("Gemini adapter", () => {
  test("translates requests and non-streaming responses", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(
      `  gemini:
    type: gemini
    api_key: gem-secret
    base_url: https://gemini.test/v1beta`,
      "gemini/gemini-test",
      async (request) => {
        expect(request.url).toBe("https://gemini.test/v1beta/models/gemini-test:generateContent");
        expect(request.headers.get("x-goog-api-key")).toBe("gem-secret");
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return Response.json({
          responseId: "response-1",
          modelVersion: "gemini-test",
          candidates: [
            {
              index: 0,
              content: { role: "model", parts: [{ text: "Sunny." }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, totalTokenCount: 10 },
        });
      },
    );

    const response = await gateway.fetch(completionRequest({ temperature: 0.2 }));
    const body = (await response.json()) as CompletionBody & ErrorBody;
    expect((upstreamBody?.generationConfig as { temperature?: number } | undefined)?.temperature).toBe(0.2);
    expect(body.choices[0]?.message.content).toBe("Sunny.");
    expect(body.usage.total_tokens).toBe(10);
  });

  test("translates Gemini SSE into OpenAI chunks", async () => {
    const gateway = gatewayFor(
      `  gemini:
    type: gemini
    api_key: gem-secret
    base_url: https://gemini.test/v1beta`,
      "gemini/gemini-test",
      async (request) => {
        expect(request.url).toEndWith(":streamGenerateContent?alt=sse");
        return new Response(
          'data: {"responseId":"response-1","modelVersion":"gemini-test","candidates":[{"content":{"parts":[{"text":"Hi"}]},"finishReason":"STOP"}]}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    );

    const response = await gateway.fetch(completionRequest({ stream: true }));
    const stream = await response.text();
    expect(stream).toContain('"content":"Hi"');
    expect(stream).toContain('"finish_reason":"stop"');
    expect(stream).toEndWith("data: [DONE]\n\n");
  });
});

const ANTHROPIC_PROVIDER = `  anthropic:
    type: anthropic
    api_key: ant-secret
    base_url: https://anthropic.test/v1`;

const GEMINI_PROVIDER = `  gemini:
    type: gemini
    api_key: gem-secret
    base_url: https://gemini.test/v1beta`;

const WEATHER_TOOL = {
  type: "function",
  function: { name: "weather", parameters: { type: "object", properties: {} } },
};

function anthropicMessageResponse(): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    model: "claude-test",
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

describe("cached and thinking tokens", () => {
  test("Anthropic reports the whole prompt, with cache reads as its cached part", async () => {
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async () =>
      Response.json({
        id: "msg_1",
        type: "message",
        model: "claude-test",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: {
          input_tokens: 50,
          cache_read_input_tokens: 1000,
          cache_creation_input_tokens: 200,
          output_tokens: 9,
        },
      }),
    );
    const body = (await (await gateway.fetch(completionRequest({}))).json()) as CompletionBody;
    expect(body.usage).toEqual({
      prompt_tokens: 1250,
      completion_tokens: 9,
      total_tokens: 1259,
      prompt_tokens_details: { cached_tokens: 1000 },
    });
  });

  test("Anthropic streams take message_delta's cumulative usage as the later word", async () => {
    const gateway = gatewayFor(
      ANTHROPIC_PROVIDER,
      "anthropic/claude-test",
      async () =>
        new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-test","usage":{"input_tokens":5,"cache_read_input_tokens":40}}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":5,"cache_read_input_tokens":80,"output_tokens":3}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const stream = await (
      await gateway.fetch(completionRequest({ stream: true, stream_options: { include_usage: true } }))
    ).text();
    expect(stream).toContain(
      '"usage":{"prompt_tokens":85,"completion_tokens":3,"total_tokens":88,"prompt_tokens_details":{"cached_tokens":80}}',
    );
  });

  test("Gemini counts thinking as completion and reports its cached prompt", async () => {
    const gateway = gatewayFor(GEMINI_PROVIDER, "gemini/gemini-test", async () =>
      Response.json({
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 100,
          cachedContentTokenCount: 70,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 20,
          totalTokenCount: 124,
        },
      }),
    );
    const body = (await (await gateway.fetch(completionRequest({}))).json()) as CompletionBody;
    expect(body.usage).toEqual({
      prompt_tokens: 100,
      completion_tokens: 24,
      total_tokens: 124,
      prompt_tokens_details: { cached_tokens: 70 },
    });
  });
});

describe("streams cut off before their usage", () => {
  test("Anthropic reports no usage rather than a prompt-only count", async () => {
    const gateway = gatewayFor(
      ANTHROPIC_PROVIDER,
      "anthropic/claude-test",
      async () =>
        new Response(
          'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":9}}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const stream = await (
      await gateway.fetch(completionRequest({ stream: true, stream_options: { include_usage: true } }))
    ).text();
    expect(stream).not.toContain('"usage"');
    expect(stream).toEndWith("data: [DONE]\n\n");
  });

  test("Gemini reports no usage for a stream that never finished", async () => {
    const gateway = gatewayFor(
      GEMINI_PROVIDER,
      "gemini/gemini-test",
      async () =>
        new Response(
          'data: {"candidates":[{"content":{"parts":[{"text":"Hi"}]}}],"usageMetadata":{"promptTokenCount":8,"candidatesTokenCount":1}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const stream = await (
      await gateway.fetch(completionRequest({ stream: true, stream_options: { include_usage: true } }))
    ).text();
    expect(stream).not.toContain('"usage"');
  });
});

describe("Anthropic translation details", () => {
  test("maps tool_choice 'none' instead of dropping it", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return anthropicMessageResponse();
    });

    const response = await gateway.fetch(completionRequest({ tools: [WEATHER_TOOL], tool_choice: "none" }));
    expect(response.status).toBe(200);
    expect(upstreamBody?.tool_choice).toEqual({ type: "none" });
  });

  test("maps parallel_tool_calls false to disable_parallel_tool_use", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return anthropicMessageResponse();
    });

    await gateway.fetch(completionRequest({ tools: [WEATHER_TOOL], parallel_tool_calls: false }));
    expect(upstreamBody?.tool_choice).toEqual({ type: "auto", disable_parallel_tool_use: true });
  });

  test.each(["low", "medium", "high", "xhigh", "max"])(
    "maps reasoning_effort %s to adaptive thinking at that effort",
    async (effort) => {
      let upstreamBody: Record<string, unknown> | undefined;
      const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return anthropicMessageResponse();
      });

      const response = await gateway.fetch(completionRequest({ reasoning_effort: effort }));
      expect(response.status).toBe(200);
      expect(upstreamBody?.thinking).toEqual({ type: "adaptive" });
      expect(upstreamBody?.output_config).toEqual({ effort });
      expect(upstreamBody).not.toHaveProperty("reasoning_effort");
    },
  );

  test("sends no thinking configuration without reasoning_effort", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return anthropicMessageResponse();
    });

    await gateway.fetch(completionRequest({}));
    expect(upstreamBody).not.toHaveProperty("thinking");
    expect(upstreamBody).not.toHaveProperty("output_config");
  });

  test("keeps thinking blocks out of the normalized message", async () => {
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async () =>
      Response.json({
        id: "msg_1",
        type: "message",
        model: "claude-test",
        content: [
          { type: "thinking", thinking: "private-thought-marker", signature: "sig" },
          { type: "redacted_thinking", data: "opaque" },
          { type: "text", text: "Sunny." },
        ],
        stop_reason: "end_turn",
        usage: { input_tokens: 1, output_tokens: 9 },
      }),
    );

    const response = await gateway.fetch(completionRequest({ reasoning_effort: "high" }));
    const text = await response.text();
    expect(text).not.toContain("private-thought-marker");
    const body = JSON.parse(text) as CompletionBody;
    expect(body.choices[0]?.message.content).toBe("Sunny.");
    expect(body.usage.completion_tokens).toBe(9);
  });

  test("keeps thinking deltas out of the translated stream", async () => {
    const gateway = gatewayFor(
      ANTHROPIC_PROVIDER,
      "anthropic/claude-test",
      async () =>
        new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-test","usage":{"input_tokens":2}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"private-thought-marker"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"private-signature-marker"}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tool_1","name":"weather"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );

    const response = await gateway.fetch(
      completionRequest({ stream: true, reasoning_effort: "high", tools: [WEATHER_TOOL] }),
    );
    const stream = await response.text();
    expect(stream).not.toContain("private-thought-marker");
    expect(stream).not.toContain("private-signature-marker");
    expect(stream).toContain('"tool_calls":[{"index":0,"id":"tool_1"');
    expect(stream).toContain('"finish_reason":"tool_calls"');
  });

  test("converts data: image URLs into base64 image blocks", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return anthropicMessageResponse();
    });

    await gateway.fetch(
      completionRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
            ],
          },
        ],
      }),
    );
    const messages = upstreamBody?.messages as Array<{ content: unknown[] }>;
    expect(messages[0]?.content).toEqual([
      { type: "text", text: "What is this?" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
    ]);
  });

  test("rejects content parts it cannot translate", async () => {
    let upstreamCalls = 0;
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async () => {
      upstreamCalls += 1;
      return anthropicMessageResponse();
    });

    const response = await gateway.fetch(
      completionRequest({
        messages: [{ role: "user", content: [{ type: "input_audio", input_audio: {} }] }],
      }),
    );
    const body = (await response.json()) as CompletionBody & ErrorBody;
    expect(response.status).toBe(400);
    expect(body.error.code).toBe("unsupported_content");
    expect(upstreamCalls).toBe(0);
  });

  test("emits usage in a dedicated final chunk when include_usage is set", async () => {
    const gateway = gatewayFor(
      ANTHROPIC_PROVIDER,
      "anthropic/claude-test",
      async () =>
        new Response(
          [
            'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude-test","usage":{"input_tokens":2}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );

    const response = await gateway.fetch(
      completionRequest({ stream: true, stream_options: { include_usage: true } }),
    );
    const stream = await response.text();
    const frames = stream.split("\n\n").filter((frame) => frame !== "");
    const usageFrame = frames.at(-2);
    expect(usageFrame).toContain('"choices":[]');
    expect(usageFrame).toContain('"total_tokens":3');
    expect(frames.at(-1)).toBe("data: [DONE]");
    const finishFrame = frames.find((frame) => frame.includes('"finish_reason":"stop"'));
    expect(finishFrame).not.toContain('"usage"');
  });
});

describe("Gemini translation details", () => {
  test.each(["minimal", "low", "medium", "high"])(
    "maps reasoning_effort %s to the thinking level of the same name",
    async (effort) => {
      let upstreamBody: Record<string, unknown> | undefined;
      const gateway = gatewayFor(GEMINI_PROVIDER, "gemini/gemini-test", async (request) => {
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return Response.json({
          candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        });
      });

      const response = await gateway.fetch(completionRequest({ reasoning_effort: effort, max_tokens: 64 }));
      expect(response.status).toBe(200);
      expect(upstreamBody?.generationConfig).toEqual({
        maxOutputTokens: 64,
        thinkingConfig: { thinkingLevel: effort },
      });
      expect(upstreamBody).not.toHaveProperty("reasoning_effort");
    },
  );

  test("converts data: image URLs into inlineData parts", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(GEMINI_PROVIDER, "gemini/gemini-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return Response.json({
        responseId: "response-1",
        candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      });
    });

    await gateway.fetch(
      completionRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
            ],
          },
        ],
      }),
    );
    const contents = upstreamBody?.contents as Array<{ parts: unknown[] }>;
    expect(contents[0]?.parts).toEqual([
      { text: "What is this?" },
      { inlineData: { mimeType: "image/png", data: "QUJD" } },
    ]);
  });

  test("rejects remote image URLs instead of silently dropping them", async () => {
    const gateway = gatewayFor(GEMINI_PROVIDER, "gemini/gemini-test", async () =>
      Response.json({ candidates: [] }),
    );

    const response = await gateway.fetch(
      completionRequest({
        messages: [
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "https://example.test/cat.png" } }],
          },
        ],
      }),
    );
    const body = (await response.json()) as CompletionBody & ErrorBody;
    expect(response.status).toBe(400);
    expect(body.error.code).toBe("unsupported_content");
  });
});

const ANTHROPIC_CURRENT_PROVIDER = `${ANTHROPIC_PROVIDER}
    sampling_parameters: drop
    forced_tool_choice: skip`;

const COMPATIBLE_PROVIDER = `  compatible:
    type: openai-compatible
    base_url: https://compatible.test/v1`;

function compatibleResponse(): Response {
  return Response.json({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 1,
    model: "model",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  });
}

describe("Anthropic provider options", () => {
  test("forwards temperature and top_p by default without reasoning_effort", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return anthropicMessageResponse();
    });

    await gateway.fetch(completionRequest({ temperature: 0.7, top_p: 0.9 }));
    expect(upstreamBody?.temperature).toBe(0.7);
    expect(upstreamBody?.top_p).toBe(0.9);
    expect(upstreamBody).not.toHaveProperty("thinking");
  });

  test.each(["forward", "drop"])(
    "leaves out temperature and top_p whenever reasoning_effort turns thinking on: %s",
    async (mode) => {
      let upstreamBody: Record<string, unknown> | undefined;
      const gateway = gatewayFor(
        `${ANTHROPIC_PROVIDER}\n    sampling_parameters: ${mode}`,
        "anthropic/claude-test",
        async (request) => {
          upstreamBody = (await request.json()) as Record<string, unknown>;
          return anthropicMessageResponse();
        },
      );

      const response = await gateway.fetch(
        completionRequest({ reasoning_effort: "low", temperature: 0.7, top_p: 0.9 }),
      );
      expect(response.status).toBe(200);
      expect(upstreamBody?.thinking).toEqual({ type: "adaptive" });
      expect(upstreamBody?.output_config).toEqual({ effort: "low" });
      expect(upstreamBody).not.toHaveProperty("temperature");
      expect(upstreamBody).not.toHaveProperty("top_p");
    },
  );

  test("drops temperature and top_p with sampling_parameters: drop", async () => {
    let upstreamBody: Record<string, unknown> | undefined;
    const gateway = gatewayFor(ANTHROPIC_CURRENT_PROVIDER, "anthropic/claude-test", async (request) => {
      upstreamBody = (await request.json()) as Record<string, unknown>;
      return anthropicMessageResponse();
    });

    const response = await gateway.fetch(
      completionRequest({ temperature: 0.7, top_p: 0.9, max_tokens: 64, stop: "END" }),
    );
    expect(response.status).toBe(200);
    expect(upstreamBody).not.toHaveProperty("temperature");
    expect(upstreamBody).not.toHaveProperty("top_p");
    expect(upstreamBody?.max_tokens).toBe(64);
    expect(upstreamBody?.stop_sequences).toEqual(["END"]);
  });

  const forcedChoices: Array<[string, unknown, Record<string, unknown>]> = [
    ["required", "required", { type: "any" }],
    [
      "a named function",
      { type: "function", function: { name: "weather" } },
      { type: "tool", name: "weather" },
    ],
  ];

  test.each(forcedChoices)(
    "forwards a forced tool choice by default: %s",
    async (_name, choice, expected) => {
      let upstreamBody: Record<string, unknown> | undefined;
      const gateway = gatewayFor(ANTHROPIC_PROVIDER, "anthropic/claude-test", async (request) => {
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return anthropicMessageResponse();
      });

      await gateway.fetch(completionRequest({ tools: [WEATHER_TOOL], tool_choice: choice }));
      expect(upstreamBody?.tool_choice).toEqual(expected);
    },
  );

  test.each(forcedChoices)(
    "skips the target for a forced tool choice with forced_tool_choice: skip: %s",
    async (_name, choice) => {
      let upstreamCalls = 0;
      const gateway = gatewayFor(ANTHROPIC_CURRENT_PROVIDER, "anthropic/claude-test", async () => {
        upstreamCalls += 1;
        return anthropicMessageResponse();
      });

      const response = await gateway.fetch(completionRequest({ tools: [WEATHER_TOOL], tool_choice: choice }));
      const body = (await response.json()) as ErrorBody;
      expect(response.status).toBe(400);
      expect(body.error.code).toBe("unsupported_parameter");
      expect(body.error.param).toBe("tool_choice");
      expect(upstreamCalls).toBe(0);
    },
  );

  test("falls back past a provider that cannot force tool use, keeping the request intact", async () => {
    const calls: Array<{ host: string; body: Record<string, unknown> }> = [];
    const gateway = gatewayFor(
      `${ANTHROPIC_CURRENT_PROVIDER}\n${COMPATIBLE_PROVIDER}`,
      "anthropic/claude-test, compatible/model",
      async (request) => {
        calls.push({
          host: new URL(request.url).host,
          body: (await request.json()) as Record<string, unknown>,
        });
        return compatibleResponse();
      },
    );

    const response = await gateway.fetch(
      completionRequest({ tools: [WEATHER_TOOL], tool_choice: "required", temperature: 0.2 }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-tinyrouter-provider")).toBe("compatible");
    expect(calls.map((call) => call.host)).toEqual(["compatible.test"]);
    expect(calls[0]?.body).toMatchObject({ tool_choice: "required", temperature: 0.2 });
  });

  test.each([
    ["auto", { tool_choice: "auto" }, { type: "auto" }],
    ["none", { tool_choice: "none" }, { type: "none" }],
    [
      "omitted, with serial calls",
      { parallel_tool_calls: false },
      { type: "auto", disable_parallel_tool_use: true },
    ],
  ])(
    "still serves a tool choice that forces no call with forced_tool_choice: skip: %s",
    async (_name, extra, expected) => {
      let upstreamBody: Record<string, unknown> | undefined;
      const gateway = gatewayFor(ANTHROPIC_CURRENT_PROVIDER, "anthropic/claude-test", async (request) => {
        upstreamBody = (await request.json()) as Record<string, unknown>;
        return anthropicMessageResponse();
      });

      const response = await gateway.fetch(completionRequest({ tools: [WEATHER_TOOL], ...extra }));
      expect(response.status).toBe(200);
      expect(upstreamBody?.tool_choice).toEqual(expected);
    },
  );
});
