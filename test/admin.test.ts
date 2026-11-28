import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig, redactConfig } from "../src/config.ts";
import type { CallerSpend } from "../src/ledger.ts";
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
  callers: CallerSpend[];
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
      {
        name: "sandbox-1",
        spent_microdollars: 2 * COST,
        budget_left_microdollars: null,
        reserved_microdollars: 0,
      },
      {
        name: "sandbox-2",
        spent_microdollars: COST,
        budget_left_microdollars: null,
        reserved_microdollars: 0,
      },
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
      reserved_microdollars: 0,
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
      {
        name: "sandbox-1",
        spent_microdollars: 2 * COST,
        budget_left_microdollars: 200 - 2 * COST,
        reserved_microdollars: 0,
      },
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
    // Settled when its body ended.
    expect(gateway.ledger.describe("sandbox-1").reserved_microdollars).toBe(0);
  });

  describe("reservations", () => {
    // Answers wait on a gate, so calls are all in flight at once.
    function gated(extra?: string) {
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let failNext = false;
      const target = setup({
        ...(extra === undefined ? {} : { extra }),
        fetch: async () => {
          if (failNext) {
            failNext = false;
            return Response.json({ error: { message: "bad" } }, { status: 400 });
          }
          await gate;
          return answer();
        },
      });
      const send = (body: Record<string, unknown>) =>
        target.gateway.fetch(
          new Request("http://test/v1/chat/completions", {
            method: "POST",
            headers: { authorization: "Bearer front-secret", "x-tinyrouter-caller": "sb" },
            body: JSON.stringify({ model: "priced", messages: [{ role: "user", content: "hi" }], ...body }),
          }),
        );
      return { ...target, open: () => open(), send, failNext: () => (failNext = true) };
    }

    test("holds calls started together to the budget", async () => {
      // The trial in #17: eight calls at once against a budget that fits few.
      const { adminCall, gateway, open, send } = gated();
      await adminCall("PUT", "/admin/callers/sb", { budget_left_microdollars: 500 });
      // "hi" is 5 tokens estimated, plus 100 of output: 105 each at $1/M.
      const calls = Array.from({ length: 8 }, () => send({ max_tokens: 100 }));
      await Bun.sleep(10);
      expect(gateway.ledger.describe("sb").reserved_microdollars).toBe(4 * 105);
      open();
      const statuses = await Promise.all(calls.map(async (call) => (await call).status));
      expect(statuses.filter((status) => status === 200).length).toBe(4);
      expect(statuses.filter((status) => status === 402).length).toBe(4);
      expect(gateway.ledger.describe("sb")).toMatchObject({
        spent_microdollars: 4 * COST,
        budget_left_microdollars: 500 - 4 * COST,
        reserved_microdollars: 0,
      });
    });

    test("says what a refused call could cost and what is left", async () => {
      const { adminCall, send } = gated();
      await adminCall("PUT", "/admin/callers/sb", { budget_left_microdollars: 100 });
      const refused = await send({ max_completion_tokens: 1000 });
      expect(refused.status).toBe(402);
      const { error } = (await refused.json()) as { error: { code: string; message: string } };
      expect(error.code).toBe("budget_exhausted");
      expect(error.message).toContain("up to 1005 micro-dollars");
      expect(error.message).toContain("has 100 left");
    });

    test("runs a call with no max_tokens alone", async () => {
      const { adminCall, gateway, open, send } = gated();
      await adminCall("PUT", "/admin/callers/sb", { budget_left_microdollars: 1_000_000 });
      const first = send({});
      await Bun.sleep(10);
      // Nothing bounds what it could cost, so it holds everything left.
      expect(gateway.ledger.describe("sb").reserved_microdollars).toBe(1_000_000);
      expect((await send({ max_tokens: 1 })).status).toBe(402);
      open();
      expect((await first).status).toBe(200);
      expect(gateway.ledger.describe("sb").reserved_microdollars).toBe(0);
      expect((await send({})).status).toBe(200);
    });

    test("bounds a call's worst case by max_tokens, then max_output_tokens, then default_max_tokens", () => {
      const { router } = createGateway(
        parseConfig(`
providers:
  capped:
    type: openai-compatible
    base_url: https://mock.test/v1
    prices:
      big: { input: 1, output: 10, max_output_tokens: 2000 }
      open: { input: 1, output: 1 }
  claude:
    type: anthropic
    api_key: k
    default_max_tokens: 3000
    prices:
      sonnet: { input: 3, output: 15 }
routes:
  both: [capped/big, claude/sonnet]
  unbounded: [capped/open, claude/sonnet]
  free: [capped/unpriced]
`),
        { logger: silentLogger },
      );
      const messages = [{ role: "user" as const, content: "hi" }];
      // 5 prompt tokens estimated.
      expect(router.worstCaseMicros({ model: "both", messages, max_tokens: 100 })).toBe(
        Math.max(5 + 100 * 10, 5 * 3 + 100 * 15),
      );
      // The worst of the route's targets, each with its own limit.
      expect(router.worstCaseMicros({ model: "both", messages })).toBe(
        Math.max(5 + 2000 * 10, 5 * 3 + 3000 * 15),
      );
      expect(router.worstCaseMicros({ model: "unbounded", messages })).toBeUndefined();
      expect(router.worstCaseMicros({ model: "free", messages })).toBe(0);
    });

    test("releases a call's hold when it fails, and charges nothing", async () => {
      const { adminCall, gateway, failNext, send } = gated();
      await adminCall("PUT", "/admin/callers/sb", { budget_left_microdollars: 500 });
      failNext();
      expect((await send({ max_tokens: 100 })).status).toBe(400);
      expect(gateway.ledger.describe("sb")).toMatchObject({
        spent_microdollars: 0,
        budget_left_microdollars: 500,
        reserved_microdollars: 0,
      });
    });

    test("leaves a caller with no budget unreserved", async () => {
      const { gateway, open, send } = gated();
      const calls = Array.from({ length: 3 }, () => send({}));
      await Bun.sleep(10);
      expect(gateway.ledger.describe("sb").reserved_microdollars).toBe(0);
      open();
      for (const call of calls) expect((await call).status).toBe(200);
    });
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
