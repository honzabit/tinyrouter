import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig, redactConfig } from "../src/config.ts";
import { silentLogger } from "../src/logger.ts";
import type { Fetch } from "../src/router.ts";
import { createGateway } from "../src/server.ts";

const config = (extra = "") =>
  parseConfig(`
server:
  admin_key: admin-secret
${extra}
  api_keys:
    front:
      key: front-secret
      names_callers: true
providers:
  mock:
    type: openai-compatible
    base_url: https://mock.test/v1
    prices:
      model-a: { input: 1, output: 1 }
routes:
  priced: [mock/model-a]
  mixed: [mock/model-free, mock/model-a]
  unpriced: [mock/model-free]
`);

// 100 prompt + 50 completion tokens at a dollar per million each.
const COST = 150;
const answer = () =>
  Response.json({
    id: "chatcmpl-1",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  });

function setup(options: { extra?: string; fetch?: Fetch } = {}) {
  const upstream: string[] = [];
  const gateway = createGateway(config(options.extra), {
    logger: silentLogger,
    fetch:
      options.fetch ??
      (async (request) => {
        upstream.push(((await request.json()) as { model: string }).model);
        return answer();
      }),
  });
  const adminCall = (method: string, path: string, body?: unknown, key = "admin-secret") =>
    gateway.fetch(
      new Request(`http://test${path}`, {
        method,
        headers: { authorization: `Bearer ${key}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const complete = (caller: string, model = "priced") =>
    gateway.fetch(
      new Request("http://test/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer front-secret", "x-tinyrouter-caller": caller },
        body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
  return { gateway, upstream, adminCall, complete };
}

interface Listing {
  boot_id: string;
  since: string;
  callers: Array<{ name: string; spent_microdollars: number; budget_left_microdollars: number | null }>;
}

describe("admin API", () => {
  test("is not served at all without admin_key", async () => {
    const gateway = createGateway(
      parseConfig(`
server:
  api_key: front-secret
providers:
  mock:
    type: openai-compatible
    base_url: https://mock.test/v1
`),
      { logger: silentLogger, fetch: async () => answer() },
    );
    const response = await gateway.fetch(
      new Request("http://test/admin/callers", { headers: { authorization: "Bearer front-secret" } }),
    );
    expect(response.status).toBe(404);
  });

  test("takes only the admin key, never an API key", async () => {
    const { adminCall } = setup();
    expect((await adminCall("GET", "/admin/callers", undefined, "front-secret")).status).toBe(401);
    expect((await adminCall("GET", "/admin/callers", undefined, "admin-secreT")).status).toBe(401);
    expect((await adminCall("GET", "/admin/callers")).status).toBe(200);
    // And the admin key opens nothing under /v1.
    const { gateway } = setup();
    const models = await gateway.fetch(
      new Request("http://test/v1/models", { headers: { authorization: "Bearer admin-secret" } }),
    );
    expect(models.status).toBe(401);
  });

  test("reports each caller's spend with the boot id and since", async () => {
    const { adminCall, complete } = setup();
    await complete("sandbox-1");
    await complete("sandbox-1");
    await complete("sandbox-2");
    const listing = (await (await adminCall("GET", "/admin/callers")).json()) as Listing;
    expect(listing.boot_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(listing.since))).toBe(false);
    expect(listing.callers).toEqual([
      { name: "sandbox-1", spent_microdollars: 2 * COST, budget_left_microdollars: null },
      { name: "sandbox-2", spent_microdollars: COST, budget_left_microdollars: null },
    ]);

    // Another process is another boot, so a reader can tell a restart from a
    // quiet minute.
    const other = (await (await setup().adminCall("GET", "/admin/callers")).json()) as Listing;
    expect(other.boot_id).not.toBe(listing.boot_id);
  });

  test("refuses a caller whose budget is spent, before anything goes upstream", async () => {
    const { adminCall, complete, upstream } = setup();
    const set = await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 200 });
    expect(set.status).toBe(200);
    expect(((await set.json()) as { caller: unknown }).caller).toEqual({
      name: "sandbox-1",
      spent_microdollars: 0,
      budget_left_microdollars: 200,
    });

    expect((await complete("sandbox-1")).status).toBe(200);
    // 50 left: still above zero, so the next call may start, and what it
    // costs is owed even though it overshoots.
    expect((await complete("sandbox-1")).status).toBe(200);
    expect(upstream.length).toBe(2);

    const refused = await complete("sandbox-1");
    expect(refused.status).toBe(402);
    const body = (await refused.json()) as { error: { type: string; code: string; message: string } };
    expect(body.error.code).toBe("budget_exhausted");
    expect(body.error.type).toBe("insufficient_quota");
    expect(upstream.length).toBe(2);

    const listing = (await (await adminCall("GET", "/admin/callers")).json()) as Listing;
    expect(listing.callers).toEqual([
      { name: "sandbox-1", spent_microdollars: 2 * COST, budget_left_microdollars: 200 - 2 * COST },
    ]);

    // Setting it again replaces what is left, and lets the caller through.
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 1000 });
    expect((await complete("sandbox-1")).status).toBe(200);
    // Zero stops a caller; null removes the budget.
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 0 });
    expect((await complete("sandbox-1")).status).toBe(402);
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: null });
    expect((await complete("sandbox-1")).status).toBe(200);
  });

  test("lets a running stream finish and still charges it", async () => {
    let release: (() => void) | undefined;
    const { adminCall, complete, gateway } = setup({
      fetch: async () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"o"}}]}\n\n'));
            release = () => {
              controller.enqueue(
                encoder.encode(
                  'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50}}\n\n',
                ),
              );
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
              controller.close();
            };
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
    });
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 100 });
    const streaming = await gateway.fetch(
      new Request("http://test/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer front-secret", "x-tinyrouter-caller": "sandbox-1" },
        body: JSON.stringify({ model: "priced", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    // Exhausted by someone else meanwhile; the stream already running goes on.
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 0 });
    expect((await complete("sandbox-1")).status).toBe(402);
    release?.();
    await streaming.text();
    expect(gateway.ledger.spent("sandbox-1")).toBe(COST);
  });

  test("holds a budgeted caller to priced targets", async () => {
    const { adminCall, complete, upstream } = setup();
    // Without a budget, an unpriced target serves as before.
    expect((await complete("sandbox-1", "unpriced")).status).toBe(200);
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 1000 });
    const refused = await complete("sandbox-1", "unpriced");
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("unpriced_target");
    // A route with a priced target later on falls through to it.
    expect((await complete("sandbox-1", "mixed")).status).toBe(200);
    expect(upstream).toEqual(["model-free", "model-a"]);
  });

  test("forgets a caller", async () => {
    const { adminCall, complete } = setup();
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 0 });
    expect((await adminCall("DELETE", "/admin/callers/sandbox-1")).status).toBe(204);
    expect(((await (await adminCall("GET", "/admin/callers")).json()) as Listing).callers).toEqual([]);
    expect((await complete("sandbox-1")).status).toBe(200);
    // Forgetting one that is not there is not an error.
    expect((await adminCall("DELETE", "/admin/callers/nobody")).status).toBe(204);
  });

  test("checks names and budgets", async () => {
    const { adminCall } = setup();
    expect(
      (await adminCall("PUT", "/admin/callers/has%20space", { budget_left_microdollars: 1 })).status,
    ).toBe(400);
    for (const bad of [{ budget_left_microdollars: 1.5 }, { budget_left_microdollars: "1" }, {}, []]) {
      const response = await adminCall("PUT", "/admin/callers/sandbox-1", bad);
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("invalid_budget");
    }
    expect((await adminCall("POST", "/admin/callers/sandbox-1", {})).status).toBe(404);
    expect((await adminCall("GET", "/admin/elsewhere")).status).toBe(404);
  });

  test("can refuse every caller with no budget set", async () => {
    const { adminCall, complete } = setup({ extra: "  require_budget: true" });
    const refused = await complete("sandbox-1");
    expect(refused.status).toBe(402);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toContain("no budget");
    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 1000 });
    expect((await complete("sandbox-1")).status).toBe(200);
  });

  test("validates the admin settings when the configuration loads", () => {
    const providers =
      "\nproviders:\n  mock:\n    type: openai-compatible\n    base_url: https://mock.test/v1\n";
    expect(() => parseConfig(`server:\n  api_key: same\n  admin_key: same${providers}`)).toThrow(ConfigError);
    expect(() => parseConfig(`server:\n  api_keys:\n    a: same\n  admin_key: same${providers}`)).toThrow(
      ConfigError,
    );
    expect(() => parseConfig(`server:\n  api_key: k\n  require_budget: true${providers}`)).toThrow(
      ConfigError,
    );
    expect(JSON.stringify(redactConfig(config()))).not.toContain("admin-secret");
  });
});

describe("GET /v1/budget", () => {
  test("tells a caller its own budget left and spend", async () => {
    const { adminCall, complete, gateway } = setup();
    const budget = (caller?: string) =>
      gateway.fetch(
        new Request("http://test/v1/budget", {
          headers: {
            authorization: "Bearer front-secret",
            ...(caller === undefined ? {} : { "x-tinyrouter-caller": caller }),
          },
        }),
      );

    const fresh = await budget("sandbox-1");
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toMatchObject({
      caller: "sandbox-1",
      spent_microdollars: 0,
      budget_left_microdollars: null,
    });

    await adminCall("PUT", "/admin/callers/sandbox-1", { budget_left_microdollars: 1000 });
    await complete("sandbox-1");
    const after = (await (await budget("sandbox-1")).json()) as Record<string, unknown>;
    expect(after).toMatchObject({
      caller: "sandbox-1",
      spent_microdollars: COST,
      budget_left_microdollars: 1000 - COST,
    });
    expect(typeof after.since).toBe("string");
    // The boot id is the admin reader's business; a caller has no use for it.
    expect(after.boot_id).toBeUndefined();

    // Without the header the front sees its own account, not anyone else's.
    expect(await (await budget()).json()).toMatchObject({ caller: "front", spent_microdollars: 0 });
    // And it still answers to a key, like everything under /v1.
    expect((await gateway.fetch(new Request("http://test/v1/budget"))).status).toBe(401);
  });

  test("has nothing to report for a key that names no caller", async () => {
    const gateway = createGateway(
      parseConfig(`
server:
  api_key: only-key
providers:
  mock:
    type: openai-compatible
    base_url: https://mock.test/v1
`),
      { logger: silentLogger, fetch: async () => answer() },
    );
    const response = await gateway.fetch(
      new Request("http://test/v1/budget", { headers: { authorization: "Bearer only-key" } }),
    );
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("no_caller");
  });
});
