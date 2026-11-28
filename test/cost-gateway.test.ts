import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig } from "../src/config.ts";
import { silentLogger } from "../src/logger.ts";
import type { Fetch } from "../src/router.ts";
import { createGateway } from "../src/server.ts";

const CONFIG = `
server:
  api_keys:
    front:
      key: front-secret
      names_callers: true
    alice: alice-secret
providers:
  mock:
    type: openai-compatible
    base_url: https://mock.test/v1
    prices:
      model-a: { input: 2, cached_input: 0.5, output: 8 }
routes:
  priced: [mock/model-a]
  unpriced: [mock/model-b]
`;

const completion = Response.json({
  id: "chatcmpl-1",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 400 } },
});
// 600 * 2 + 400 * 0.5 + 100 * 8
const COMPLETION_COST = 1200 + 200 + 800;

const encoder = new TextEncoder();
const chunk = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`;

function gateway(fetchFn: Fetch) {
  return createGateway(parseConfig(CONFIG), { logger: silentLogger, fetch: fetchFn });
}

function call(
  target: ReturnType<typeof gateway>,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return target.fetch(
    new Request("http://test/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer front-secret", ...headers },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
    }),
  );
}

describe("prices and cost", () => {
  test("returns a completion's cost and charges it to the caller the front named", async () => {
    const target = gateway(async () => completion.clone());
    const response = await call(target, { model: "priced" }, { "x-tinyrouter-caller": "sandbox-1" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-tinyrouter-cost")).toBe(String(COMPLETION_COST));
    expect(((await response.json()) as { id: string }).id).toBe("chatcmpl-1");
    expect(target.ledger.spent("sandbox-1")).toBe(COMPLETION_COST);
    // Counted once, against the caller named and not against the front.
    expect(target.ledger.spent("front")).toBe(0);

    const metrics = await (await target.fetch(new Request("http://test/metrics"))).text();
    expect(metrics).toContain(
      `tinyrouter_cost_microdollars_total{provider="mock",model="model-a"} ${COMPLETION_COST}`,
    );
    // Never by caller: /metrics is open by default.
    expect(metrics).not.toContain("sandbox-1");
  });

  test("charges a key's own name when no caller is named", async () => {
    const target = gateway(async () => completion.clone());
    await call(target, { model: "priced" });
    expect(target.ledger.spent("front")).toBe(COMPLETION_COST);
  });

  test("records a stream's cost once its body ends, with no header", async () => {
    const frames =
      'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n' +
      "data: [DONE]\n\n";
    const target = gateway(
      async () => new Response(frames, { headers: { "content-type": "text/event-stream" } }),
    );
    const response = await call(
      target,
      { model: "priced", stream: true, stream_options: { include_usage: true } },
      { "x-tinyrouter-caller": "sandbox-2" },
    );
    expect(response.headers.get("x-tinyrouter-cost")).toBeNull();
    expect(target.ledger.spent("sandbox-2")).toBe(0);
    expect(await response.text()).toBe(frames);
    expect(target.ledger.spent("sandbox-2")).toBe(10 * 2 + 2 * 8);
  });

  test("states no cost for a target with no price, rather than zero", async () => {
    const target = gateway(async () => completion.clone());
    const response = await call(target, { model: "unpriced" }, { "x-tinyrouter-caller": "sandbox-3" });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-tinyrouter-cost")).toBeNull();
    expect(target.ledger.spent("sandbox-3")).toBe(0);
  });

  test("answers a completion whose body breaks off with an error, still charging what was reported", async () => {
    const target = gateway(async () => {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        // Erroring a stream discards what is queued, so the break comes on
        // the read after the bytes that were delivered.
        pull(controller) {
          pulls += 1;
          if (pulls > 1) controller.error(new Error("connection reset"));
          else
            controller.enqueue(
              new TextEncoder().encode('{"usage":{"prompt_tokens":10,"completion_tokens":1},'),
            );
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    });
    const response = await call(target, { model: "priced" }, { "x-tinyrouter-caller": "sandbox-4" });
    expect(response.status).toBe(502);
    expect(target.ledger.spent("sandbox-4")).toBe(10 * 2 + 1 * 8);
  });

  test("validates prices when the configuration loads", () => {
    const withPrice = (price: string) =>
      parseConfig(`
providers:
  mock:
    type: openai-compatible
    base_url: https://mock.test/v1
    prices:
      model-a: ${price}
`);
    expect(withPrice("{ input: 1, output: 2 }").providers.mock?.prices["model-a"]).toEqual({
      input: 1,
      output: 2,
    });
    expect(() => withPrice("{ input: -1, output: 2 }")).toThrow(ConfigError);
    expect(() => withPrice("{ input: 1 }")).toThrow(ConfigError);
    expect(() => withPrice("{ input: 1, output: 2, cache_write: 3 }")).toThrow(ConfigError);
  });

  describe("usage is always requested", () => {
    const asked =
      'data: {"choices":[{"index":0,"delta":{"content":"ok"}}],"usage":null}\n\n' +
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n' +
      "data: [DONE]\n\n";
    const unasked = 'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n' + "data: [DONE]\n\n";

    test("asks upstream for usage and hands the client the stream it asked for", async () => {
      const sent: Array<Record<string, unknown>> = [];
      const target = gateway(async (request) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return new Response(asked, { headers: { "content-type": "text/event-stream" } });
      });
      const response = await call(
        target,
        { model: "priced", stream: true, stream_options: { include_usage: false } },
        { "x-tinyrouter-caller": "sandbox-5" },
      );
      expect(await response.text()).toBe(unasked);
      expect(sent[0]?.stream_options).toEqual({ include_usage: true });
      expect(target.ledger.spent("sandbox-5")).toBe(10 * 2 + 2 * 8);

      // A client that asked gets the frame, as before.
      const askedFor = await call(target, {
        model: "priced",
        stream: true,
        stream_options: { include_usage: true },
      });
      expect(await askedFor.text()).toBe(asked);
    });

    test("leaves a server that cannot take stream_options alone when told to", async () => {
      const sent: Array<Record<string, unknown>> = [];
      const config = parseConfig(
        CONFIG.replace(
          "base_url: https://mock.test/v1",
          "base_url: https://mock.test/v1\n    stream_usage: forward",
        ),
      );
      const target = createGateway(config, {
        logger: silentLogger,
        fetch: async (request) => {
          sent.push((await request.json()) as Record<string, unknown>);
          return new Response(unasked, { headers: { "content-type": "text/event-stream" } });
        },
      });
      await (await call(target, { model: "priced", stream: true })).text();
      expect(sent[0]?.stream_options).toBeUndefined();
    });

    test("counts a stream that ends with no usage instead of pricing it at zero", async () => {
      const logs: Array<Record<string, unknown>> = [];
      const target = createGateway(parseConfig(CONFIG), {
        logger: { log: (record) => logs.push(record as unknown as Record<string, unknown>) },
        // The provider cut the stream before its usage frame.
        fetch: async () => new Response(unasked, { headers: { "content-type": "text/event-stream" } }),
      });
      await (
        await call(target, { model: "priced", stream: true }, { "x-tinyrouter-caller": "sandbox-6" })
      ).text();
      expect(target.ledger.spent("sandbox-6")).toBe(0);
      const metrics = await (await target.fetch(new Request("http://test/metrics"))).text();
      expect(metrics).toContain('tinyrouter_usage_missing_total{provider="mock",model="model-a"} 1');
      expect(logs.find((record) => record.event === "usage_missing")).toMatchObject({
        caller: "sandbox-6",
        provider: "mock",
        model: "model-a",
      });
    });

    test("reads on after a client cancels, and charges the usage at the end", async () => {
      // The provider goes on generating after the client leaves, and reports
      // what it all cost last. A client cancelling just before that frame
      // must not get the answer free.
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const target = gateway(async () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode(chunk("o")));
            await gate;
            controller.enqueue(encoder.encode(chunk("k")));
            controller.enqueue(
              encoder.encode('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n'),
            );
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      const response = await call(
        target,
        { model: "priced", stream: true },
        { "x-tinyrouter-caller": "sb-7" },
      );
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      release();
      await Bun.sleep(20);
      expect(target.ledger.spent("sb-7")).toBe(10 * 2 + 2 * 8);
      const metrics = await (await target.fetch(new Request("http://test/metrics"))).text();
      expect(metrics).not.toContain("tinyrouter_usage_missing_total{");
      expect(metrics).toContain(
        'tinyrouter_response_bodies_total{provider="mock",model="model-a",outcome="cancelled"} 1',
      );
    });

    test("charges an estimate when a cancelled stream outlasts the drain", async () => {
      const logs: Array<Record<string, unknown>> = [];
      const target = createGateway(parseConfig(CONFIG), {
        logger: { log: (record) => logs.push(record as unknown as Record<string, unknown>) },
        drain: { ms: 20, bytes: 1_000_000 },
        fetch: async () => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              // 40 bytes of text: 10 tokens.
              controller.enqueue(encoder.encode(chunk("x".repeat(40))));
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      });
      const response = await call(
        target,
        { model: "priced", stream: true },
        { "x-tinyrouter-caller": "sb-8" },
      );
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      await Bun.sleep(60);
      // The prompt "hi" is 1 token plus 4 for the message: 5 * 2 + 10 * 8.
      expect(target.ledger.spent("sb-8")).toBe(5 * 2 + 10 * 8);
      const metrics = await (await target.fetch(new Request("http://test/metrics"))).text();
      expect(metrics).toContain('tinyrouter_usage_missing_total{provider="mock",model="model-a"} 1');
      expect(metrics).toContain('tinyrouter_usage_estimated_total{provider="mock",model="model-a"} 1');
      expect(logs.find((record) => record.event === "usage_estimated")).toMatchObject({
        caller: "sb-8",
        prompt_tokens: 5,
        completion_tokens: 10,
        cost_microdollars: 90,
      });
      expect(logs.find((record) => record.event === "usage_missing")).toBeUndefined();
    });

    test("stops reading a cancelled stream past the drain's byte bound", async () => {
      let pulls = 0;
      const target = createGateway(parseConfig(CONFIG), {
        logger: silentLogger,
        drain: { ms: 10_000, bytes: 1_000 },
        fetch: async () => {
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              controller.enqueue(encoder.encode(chunk("y".repeat(400))));
            },
          });
          return new Response(body, { headers: { "content-type": "text/event-stream" } });
        },
      });
      const response = await call(
        target,
        { model: "priced", stream: true },
        { "x-tinyrouter-caller": "sb-9" },
      );
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();
      await Bun.sleep(20);
      const settled = pulls;
      expect(target.ledger.spent("sb-9")).toBeGreaterThan(0);
      await Bun.sleep(20);
      expect(pulls).toBe(settled);
    });

    test("charges an estimate for a stream the provider cuts", async () => {
      const target = gateway(async () => {
        let sent = false;
        // Erroring drops whatever is still queued, so the break comes on the
        // read after the text.
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("connection reset"));
            else controller.enqueue(encoder.encode(chunk("x".repeat(40))));
            sent = true;
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      const response = await call(
        target,
        { model: "priced", stream: true },
        { "x-tinyrouter-caller": "sb-10" },
      );
      await response.text().catch(() => {});
      expect(target.ledger.spent("sb-10")).toBe(5 * 2 + 10 * 8);
      const metrics = await (await target.fetch(new Request("http://test/metrics"))).text();
      expect(metrics).toContain('tinyrouter_usage_estimated_total{provider="mock",model="model-a"} 1');
    });

    test("charges nothing for a stream cut before any text", async () => {
      const target = gateway(async () => {
        let sent = false;
        // Erroring drops whatever is still queued, so the break comes on the
        // read after the text.
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) controller.error(new Error("connection reset"));
            else controller.enqueue(encoder.encode(": keepalive\n\n"));
            sent = true;
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      });
      const response = await call(
        target,
        { model: "priced", stream: true },
        { "x-tinyrouter-caller": "sb-11" },
      );
      await response.text().catch(() => {});
      expect(target.ledger.spent("sb-11")).toBe(0);
    });

    test("charges a completion whose client leaves while it is read", async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const text = JSON.stringify({
        id: "c",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      });
      const target = gateway(async () => {
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(encoder.encode(text.slice(0, 10)));
            await gate;
            controller.enqueue(encoder.encode(text.slice(10)));
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "application/json" } });
      });
      const client = new AbortController();
      const pending = target.fetch(
        new Request("http://test/v1/chat/completions", {
          method: "POST",
          signal: client.signal,
          headers: { authorization: "Bearer front-secret", "x-tinyrouter-caller": "sb-12" },
          body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      await Bun.sleep(10);
      client.abort();
      release();
      expect((await pending).status).toBe(499);
      expect(target.ledger.spent("sb-12")).toBe(10 * 2 + 2 * 8);
    });
  });
});
