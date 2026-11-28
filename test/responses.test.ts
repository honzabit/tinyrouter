import { describe, expect, test } from "bun:test";
import { parseConfig } from "../src/config.ts";
import { silentLogger } from "../src/logger.ts";
import type { Fetch } from "../src/router.ts";
import { createGateway } from "../src/server.ts";

const CONFIG = `
server:
  admin_key: admin-secret
  api_keys:
    front: { key: front-secret, names_callers: true }
providers:
  local:
    type: openai-compatible
    base_url: https://local.test/v1
    prices:
      qwen: { input: 1, cached_input: 0.5, output: 10 }
  claude:
    type: anthropic
    api_key: k
filters:
  - type: redact
    patterns: [email]
routes:
  codex: [local/qwen]
  mixed: [claude/sonnet, local/qwen]
  native: [claude/sonnet]
`;

const encoder = new TextEncoder();
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 20 };
// 60 * 1 + 40 * 0.5 + 20 * 10
const COST = 60 + 20 + 200;

const completed = {
  id: "resp_1",
  object: "response",
  status: "completed",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
  usage,
};

const frames = [
  `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", usage: null } })}\n\n`,
  `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "o" })}\n\n`,
  `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "k" })}\n\n`,
  `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`,
].join("");

function setup(fetchFn: Fetch) {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const gateway = createGateway(parseConfig(CONFIG), {
    logger: silentLogger,
    fetch: async (request) => {
      sent.push({ url: request.url, body: (await request.clone().json()) as Record<string, unknown> });
      return fetchFn(request);
    },
  });
  const call = (body: Record<string, unknown>, caller = "sb") =>
    gateway.fetch(
      new Request("http://test/v1/responses", {
        method: "POST",
        headers: { authorization: "Bearer front-secret", "x-tinyrouter-caller": caller },
        body: JSON.stringify({ model: "codex", input: "hi", ...body }),
      }),
    );
  const admin = (method: string, path: string, body?: unknown) =>
    gateway.fetch(
      new Request(`http://test${path}`, {
        method,
        headers: { authorization: "Bearer admin-secret" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { gateway, sent, call, admin };
}

describe("POST /v1/responses", () => {
  test("passes a response through to the provider's /responses and charges it", async () => {
    const { gateway, sent, call } = setup(async () => Response.json(completed));
    const response = await call({ store: false, reasoning: { effort: "low" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(completed);
    expect(response.headers.get("x-tinyrouter-cost")).toBe(String(COST));
    expect(response.headers.get("x-tinyrouter-model")).toBe("qwen");
    expect(sent[0]?.url).toBe("https://local.test/v1/responses");
    // Only the model is changed; the rest goes as the client sent it.
    expect(sent[0]?.body).toEqual({ model: "qwen", input: "hi", store: false, reasoning: { effort: "low" } });
    expect(gateway.ledger.spent("sb")).toBe(COST);
  });

  test("streams a response byte for byte and charges its completed event's usage", async () => {
    const { gateway, sent, call } = setup(
      async () => new Response(frames, { headers: { "content-type": "text/event-stream" } }),
    );
    const response = await call({ stream: true });
    expect(response.headers.get("content-type")).toStartWith("text/event-stream");
    expect(await response.text()).toBe(frames);
    // No stream_options: the Responses API has none, and reports usage anyway.
    expect(sent[0]?.body.stream_options).toBeUndefined();
    expect(gateway.ledger.spent("sb")).toBe(COST);
  });

  test("charges an estimate for a response stream the provider cuts", async () => {
    let sentText = false;
    const { gateway, call } = setup(async () => {
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sentText) {
            controller.error(new Error("connection reset"));
            return;
          }
          sentText = true;
          const delta = { type: "response.output_text.delta", delta: "x".repeat(40) };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(delta)}\n\n`));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
    const response = await call({ stream: true, instructions: "abcd" });
    await response.text().catch(() => {});
    // Prompt: 1 for the instructions, 4 + 1 for the input; 10 of output.
    expect(gateway.ledger.spent("sb")).toBe(6 * 1 + 10 * 10);
  });

  test("skips targets whose adapter does not speak the Responses API", async () => {
    const { sent, call } = setup(async () => Response.json(completed));
    expect((await call({ model: "mixed" })).status).toBe(200);
    expect(sent.map((request) => request.url)).toEqual(["https://local.test/v1/responses"]);

    const refused = await call({ model: "native" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("unsupported_endpoint");
  });

  test("applies the provider's filters to instructions and input items", async () => {
    const { sent, call } = setup(async () => Response.json(completed));
    const response = await call({
      instructions: "mail a@example.com",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "to b@example.com" }] },
        { type: "message", role: "user", content: "c@example.com" },
        { type: "function_call", call_id: "c1", name: "send", arguments: '{"to":"d@example.com"}' },
        { type: "function_call_output", call_id: "c1", output: "sent to e@example.com" },
      ],
    });
    expect(response.headers.get("x-tinyrouter-redactions")).toBe("5");
    const body = JSON.stringify(sent[0]?.body);
    expect(body).not.toContain("@example.com");
    expect(body).toContain("[redacted:email]");
  });

  test("holds a call's max_output_tokens against the caller's budget", async () => {
    const { call, admin } = setup(async () => Response.json(completed));
    await admin("PUT", "/admin/callers/sb", { budget_left_microdollars: 1000 });
    // 5 prompt tokens + 1000 output at $10/M: more than is left.
    const refused = await call({ max_output_tokens: 1000 });
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain(
      "max_output_tokens",
    );
    expect((await call({ max_output_tokens: 50 })).status).toBe(200);
  });

  test("refuses a request with no input", async () => {
    const { call } = setup(async () => Response.json(completed));
    const refused = await call({ input: undefined });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
  });
});
