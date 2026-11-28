import { createHash, timingSafeEqual } from "node:crypto";
import { identifier, keySecret, type TinyRouterConfig } from "./config.ts";
import { clientClosedRequest, errorResponse, GatewayError, unknownErrorResponse } from "./errors.ts";
import { type CallerSpend, Ledger, type Reservation } from "./ledger.ts";
import type { Logger } from "./logger.ts";
import { jsonLogger } from "./logger.ts";
import { Metrics } from "./metrics.ts";
import { createAdapters } from "./providers/index.ts";
import { type Fetch, Router } from "./router.ts";
import { chatRequestSchema, type RouteRequest, responsesRequestSchema } from "./types.ts";
import type { DrainBounds } from "./usage.ts";
import { VERSION } from "./version.ts";

interface Caller {
  // The name of the key that matched, when there is more than one to tell
  // apart. A single api_key names nobody, so a log line gains nothing from a
  // constant field repeated on every request.
  client?: string;
  // Who the request is for, as named by a key that may name its callers.
  // Absent otherwise, and then the key's own name stands for the caller.
  caller?: string;
  // Set only on a key marked names_callers.
  namesCallers?: boolean;
}

// The header a trusted front uses to say who a request is for.
const CALLER_HEADER = "x-tinyrouter-caller";
const MAX_CALLER_LENGTH = 128;

// Comparing digests rather than the secrets themselves. They are a fixed 32
// bytes, so every key costs identical work and the time a rejection takes says
// nothing - not how long the presented key was, and not how many configured
// keys happen to share a length. Comparing the raw strings cannot do that,
// because timingSafeEqual throws unless the lengths already match.
const digest = (secret: string): Buffer => createHash("sha256").update(secret).digest();

interface KeyTable {
  // No key configured at all: the gateway is open and says so once, here,
  // rather than at each place that asks.
  open: boolean;
  entries: Array<{ name?: string; digest: Buffer; namesCallers: boolean }>;
}

// Built once at construction: hashing every configured secret on every request
// would be work repeated for a value that cannot change.
function keyTable(server: TinyRouterConfig["server"]): KeyTable {
  if (server.api_keys !== undefined) {
    return {
      open: false,
      entries: Object.entries(server.api_keys).map(([name, value]) => ({
        name,
        digest: digest(keySecret(value)),
        namesCallers: typeof value !== "string" && value.names_callers,
      })),
    };
  }
  if (server.api_key !== undefined)
    return { open: false, entries: [{ digest: digest(server.api_key), namesCallers: false }] };
  return { open: true, entries: [] };
}

// Returns the caller when the request may proceed, or undefined when it may
// not. An open gateway returns an empty caller.
function authorize(request: Request, keys: KeyTable): Caller | undefined {
  if (keys.open) return {};
  const header = request.headers.get("authorization");
  // The scheme name is case-insensitive (RFC 9110), and some clients send it
  // lowercase; refusing those would turn a valid key into a 401.
  if (header === null || !/^bearer /i.test(header)) return undefined;
  const presented = digest(header.slice(7));

  // Every entry is compared, with no early exit on a hit: returning as soon as
  // one matches would make the reply arrive sooner for a key listed first,
  // which over enough requests says something about the set.
  let found: Caller | undefined;
  for (const entry of keys.entries) {
    if (timingSafeEqual(presented, entry.digest) && found === undefined) {
      found = entry.name === undefined ? {} : { client: entry.name, namesCallers: entry.namesCallers };
    }
  }
  return found;
}

function badCaller(message: string, code: string): GatewayError {
  return new GatewayError({ message, status: 400, type: "invalid_request_error", code });
}

// Settles who an authorized /v1 request is for. Only a key marked
// names_callers may say, and what it says is checked rather than trusted
// blindly: the name ends up in logs and in accounting, so it has to be a name.
// It may not be a configured key's name either, or a front could have its
// traffic counted as another key's - the matched key's name is never
// overridden, only joined by the caller's.
function nameCaller(request: Request, caller: Caller, keys: KeyTable): Caller {
  const named = request.headers.get(CALLER_HEADER);
  if (named === null) return caller;
  if (caller.namesCallers !== true) {
    // Refused rather than ignored: a client sending it believes it is being
    // counted as someone, and silently counting it as itself would be a
    // surprise discovered on an invoice.
    throw badCaller(`Only a key marked names_callers may send ${CALLER_HEADER}.`, "caller_not_allowed");
  }
  if (named.length === 0 || named.length > MAX_CALLER_LENGTH || !identifier.test(named)) {
    throw badCaller(
      `${CALLER_HEADER} must be 1-${MAX_CALLER_LENGTH} letters, digits, '_', '.' or '-', starting with a letter or digit.`,
      "invalid_caller",
    );
  }
  if (keys.entries.some((entry) => entry.name === named)) {
    throw badCaller(`${CALLER_HEADER} may not name a configured key.`, "invalid_caller");
  }
  return { ...caller, caller: named };
}

// The fields a log line carries about who made a request: the key that
// matched, and the caller a front named, when there is one.
function callerFields(caller: Caller | undefined): { client?: string; caller?: string } {
  return {
    ...(caller?.client === undefined ? {} : { client: caller.client }),
    ...(caller?.caller === undefined ? {} : { caller: caller.caller }),
  };
}

function requestId(request: Request): string {
  const supplied = request.headers.get("x-request-id");
  return supplied !== null && supplied.length > 0 && supplied.length <= 128 ? supplied : crypto.randomUUID();
}

// The only endpoints ever shared with a browser. api_key is optional, so a
// gateway may be running open on localhost; if a page could reach completions
// cross-origin it could spend the operator's provider credits, and the
// preflight it cannot pass is what prevents that.
const SHARED_PATHS = new Set(["/", "/healthz", "/readyz", "/metrics", "/v1/models"]);

function corsHeaders(request: Request, allowed: readonly string[] | undefined): Record<string, string> {
  if (allowed === undefined) return {};
  const origin = request.headers.get("origin");
  // Vary whichever way it goes: the response depends on Origin, so a cache
  // must never hand one origin's copy to another.
  if (origin === null || !allowed.includes(origin)) return { vary: "Origin" };
  // Echo the exact origin that asked, never a wildcard, and never
  // Allow-Credentials: the key travels in a header, not ambiently. Without
  // Expose-Headers a page can read only the safelisted few, so the request id
  // that ties a click to a log line would be sent and then withheld.
  return {
    "access-control-allow-origin": origin,
    "access-control-expose-headers": "x-request-id",
    vary: "Origin",
  };
}

function withCors(response: Response, headers: Record<string, string>): Response {
  for (const [name, value] of Object.entries(headers)) {
    // Vary is a list. Replacing it would drop whatever else a response already
    // varies on, and a shared cache would then serve one variant for all of it.
    if (name === "vary") response.headers.append(name, value);
    else response.headers.set(name, value);
  }
  return response;
}

function bodyTooLarge(maxBytes: number): GatewayError {
  return new GatewayError({
    message: `Request body exceeds the ${maxBytes}-byte limit.`,
    status: 413,
    type: "invalid_request_error",
    code: "body_too_large",
  });
}

async function readBody(request: Request, maxBytes: number, idleMs: number): Promise<unknown> {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) > maxBytes) {
    throw bodyTooLarge(maxBytes);
  }

  // Enforce the limit while reading so a chunked body cannot buffer unbounded.
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (request.body !== null) {
    const reader = request.body.getReader();
    // Stopping by cancelling the reader keeps the loop down to the one promise
    // it has to await anyway. Racing a longer-lived promise per chunk would
    // attach a reaction per chunk, making the cost of a body scale with the
    // framing the client chose rather than with the bytes maxBytes bounds.
    let interrupted: "disconnected" | "idle" | undefined;
    const interrupt = (reason: "disconnected" | "idle", because: string) => {
      if (interrupted !== undefined) return;
      interrupted = reason;
      void reader.cancel(new Error(because)).catch(() => {});
    };
    const disconnect = () => interrupt("disconnected", "The client closed the request.");
    // Bound the gap between chunks, not the whole upload: a slow client keeps
    // its request, a silent one does not keep the handler.
    const idleTimer = setTimeout(() => interrupt("idle", "Request body stalled."), idleMs);
    if (request.signal.aborted) disconnect();
    else request.signal.addEventListener("abort", disconnect, { once: true });
    try {
      while (true) {
        const { done, value } = await reader.read();
        // Cancelling resolves the pending read as done, so why the read ended
        // has to be settled before a done is taken at face value.
        if (interrupted === "disconnected") throw clientClosedRequest();
        if (interrupted === "idle") {
          throw new GatewayError({
            message: `The request body stopped arriving for ${idleMs}ms.`,
            status: 408,
            type: "invalid_request_error",
            code: "body_timeout",
          });
        }
        if (done) break;
        idleTimer.refresh();
        total += value.byteLength;
        if (total > maxBytes) {
          // Tearing down a broken stream can reject; that must not cost the
          // caller the reason its request was refused.
          await reader.cancel(new Error("Request body too large.")).catch(() => {});
          throw bodyTooLarge(maxBytes);
        }
        chunks.push(value);
      }
    } catch (error) {
      // A peer that vanishes mid-upload surfaces as a stream error. The
      // gateway did nothing wrong, so it reports a closed request rather than
      // a fault of its own.
      if (error instanceof GatewayError) throw error;
      throw clientClosedRequest(error);
    } finally {
      clearTimeout(idleTimer);
      request.signal.removeEventListener("abort", disconnect);
      reader.releaseLock();
    }
  }

  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new GatewayError({
      message: "Request body must be valid JSON.",
      status: 400,
      type: "invalid_request_error",
      code: "invalid_json",
      cause: error,
    });
  }
}

function notFound(): GatewayError {
  return new GatewayError({
    message: "Endpoint not found.",
    status: 404,
    type: "invalid_request_error",
    code: "not_found",
  });
}

const CALLER_PATH = /^\/admin\/callers\/([^/]+)$/;
const MAX_ADMIN_BODY_BYTES = 4096;

function validCallerName(name: string): boolean {
  return name.length <= MAX_CALLER_LENGTH && identifier.test(name);
}

// A budget is whole micro-dollars, or null for none. Zero and below are
// allowed: they are how a caller is stopped without being forgotten.
function budgetFrom(body: unknown): number | null {
  const value =
    body !== null && typeof body === "object"
      ? (body as Record<string, unknown>).budget_left_microdollars
      : undefined;
  if (value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new GatewayError({
    message: "budget_left_microdollars must be a whole number of micro-dollars, or null for no budget.",
    status: 400,
    type: "invalid_request_error",
    code: "invalid_budget",
    param: "budget_left_microdollars",
  });
}

export interface Gateway {
  fetch(request: Request): Promise<Response>;
  ledger: Ledger;
  metrics: Metrics;
  router: Router;
}

export function createGateway(
  config: TinyRouterConfig,
  // drain is for tests, which cannot wait out the real bounds.
  options: { fetch?: Fetch; logger?: Logger; drain?: DrainBounds } = {},
): Gateway {
  const metrics = new Metrics();
  const ledger = new Ledger();
  const logger = options.logger ?? jsonLogger;
  const keys = keyTable(config.server);
  const router = new Router(
    config,
    createAdapters(config),
    metrics,
    options.fetch ?? fetch,
    undefined,
    undefined,
    options.drain,
  );

  const adminDigest = config.server.admin_key === undefined ? undefined : digest(config.server.admin_key);

  // Callers' spend and budgets. Never shared with a browser, never reachable
  // with an API key, and not served at all without admin_key - an endpoint
  // that sets budgets should not exist by default.
  async function admin(request: Request, url: URL, id: string): Promise<Response> {
    if (adminDigest === undefined) return errorResponse(notFound(), id);
    const header = request.headers.get("authorization");
    if (
      header === null ||
      !/^bearer /i.test(header) ||
      !timingSafeEqual(digest(header.slice(7)), adminDigest)
    ) {
      logger.log({
        level: "warn",
        event: "request_rejected",
        request_id: id,
        path: url.pathname,
        error_type: "invalid_admin_key",
      });
      return errorResponse(
        new GatewayError({
          message: "Invalid or missing admin key.",
          status: 401,
          type: "authentication_error",
          code: "invalid_admin_key",
        }),
        id,
      );
    }
    const headers = { "cache-control": "no-store", "x-request-id": id };
    if (url.pathname === "/admin/callers" && request.method === "GET") {
      return Response.json(
        { boot_id: ledger.bootId, since: ledger.since, callers: ledger.list() },
        { headers },
      );
    }
    const name = CALLER_PATH.exec(url.pathname)?.[1];
    if (name === undefined || (request.method !== "PUT" && request.method !== "DELETE")) {
      return errorResponse(notFound(), id);
    }
    if (!validCallerName(name)) {
      return errorResponse(
        new GatewayError({
          message: `A caller name is 1-${MAX_CALLER_LENGTH} letters, digits, '_', '.' or '-', starting with a letter or digit.`,
          status: 400,
          type: "invalid_request_error",
          code: "invalid_caller",
        }),
        id,
      );
    }
    try {
      if (request.method === "DELETE") {
        ledger.forget(name);
        logger.log({ level: "info", event: "caller_forgotten", request_id: id, caller: name });
        return new Response(null, { status: 204, headers });
      }
      const budget = budgetFrom(await readBody(request, MAX_ADMIN_BODY_BYTES, config.server.body_timeout_ms));
      const updated: CallerSpend = ledger.setBudget(name, budget);
      logger.log({
        level: "info",
        event: "budget_set",
        request_id: id,
        caller: name,
        budget_left_microdollars: budget,
      });
      return Response.json({ boot_id: ledger.bootId, since: ledger.since, caller: updated }, { headers });
    } catch (error) {
      if (error instanceof GatewayError) return errorResponse(error, id);
      return unknownErrorResponse(id);
    }
  }

  async function handle(request: Request): Promise<Response> {
    const id = requestId(request);
    const url = new URL(request.url);

    const cors = corsHeaders(request, config.server.allow_origin);
    // Whether this path may be read by a browser, decided once: three branches
    // needed it and two of them originally shipped without it.
    const shared = SHARED_PATHS.has(url.pathname) ? cors : {};
    // Only while CORS is switched on. Answering a preflight before the auth
    // gate is right for a browser flow and wrong for everyone else: off, the
    // gate has to keep applying to every method.
    if (
      config.server.allow_origin !== undefined &&
      request.method === "OPTIONS" &&
      SHARED_PATHS.has(url.pathname)
    ) {
      return withCors(
        new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-methods": "GET, OPTIONS",
            "access-control-allow-headers": "authorization, content-type, x-request-id",
            "access-control-max-age": "600",
          },
        }),
        cors,
      );
    }

    if (
      config.server.protect_observability &&
      // /healthz stays open whatever this says - it reports only that the
      // process is alive, and a probe cannot carry a credential. / is gated
      // because it names the running version.
      (url.pathname === "/metrics" || url.pathname === "/readyz" || url.pathname === "/") &&
      authorize(request, keys) === undefined
    ) {
      logger.log({
        level: "warn",
        event: "request_rejected",
        request_id: id,
        path: url.pathname,
        error_type: "invalid_api_key",
      });
      return withCors(
        errorResponse(
          new GatewayError({
            message: "Invalid or missing API key.",
            status: 401,
            type: "authentication_error",
            code: "invalid_api_key",
          }),
          id,
        ),
        shared,
      );
    }

    if (url.pathname === "/healthz") return withCors(Response.json({ status: "ok" }), cors);
    if (url.pathname === "/readyz") {
      const circuits = router.circuitStates();
      return withCors(
        Response.json({
          // Demoted is not removed - a cooling provider is still tried, and other
          // targets still serve - so readiness does not flip and pull the process
          // out of rotation over it.
          status: "ready",
          providers: Object.keys(config.providers).length,
          circuit_breaker: {
            enabled: circuits.enabled,
            open: circuits.providers.filter((p) => p.open).map((p) => p.id),
          },
        }),
        cors,
      );
    }
    if (url.pathname === "/metrics") {
      return withCors(
        new Response(metrics.render(router.circuitStates().providers), {
          headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
        }),
        cors,
      );
    }
    if (url.pathname === "/") {
      return withCors(Response.json({ name: "TinyRouter", version: VERSION, status: "ok" }), cors);
    }

    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return admin(request, url, id);

    const authorized = url.pathname.startsWith("/v1/") ? authorize(request, keys) : undefined;
    if (url.pathname.startsWith("/v1/") && authorized === undefined) {
      // Never the presented credential, only that one was refused.
      logger.log({
        level: "warn",
        event: "request_rejected",
        request_id: id,
        path: url.pathname,
        error_type: "invalid_api_key",
      });
      // Counted like any other outcome, so a burst of them is visible to
      // whatever already watches tinyrouter_requests_total.
      metrics.requestStarted();
      metrics.requestFinished({ provider: "none", model: "unknown", status: "401" });
      return withCors(
        errorResponse(
          new GatewayError({
            message: "Invalid or missing API key.",
            status: 401,
            type: "authentication_error",
            code: "invalid_api_key",
          }),
          id,
        ),
        // A shared endpoint shares its refusals too, or a browser reports a
        // CORS failure for what is really a bad key and the operator debugs
        // the wrong thing.
        shared,
      );
    }

    let caller: Caller | undefined;
    try {
      caller = authorized === undefined ? undefined : nameCaller(request, authorized, keys);
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      logger.log({
        level: "warn",
        event: "request_rejected",
        request_id: id,
        path: url.pathname,
        error_type: error.code ?? error.type,
        ...callerFields(authorized),
      });
      metrics.requestStarted();
      metrics.requestFinished({ provider: "none", model: "unknown", status: String(error.status) });
      return withCors(errorResponse(error, id), shared);
    }

    // A caller's own view of what it has left, so a client can stop before
    // it is refused rather than learn from a 402. Only ever its own: the
    // name comes from the key or the front, never from the request path.
    if (url.pathname === "/v1/budget" && request.method === "GET") {
      const account = caller?.caller ?? caller?.client;
      if (account === undefined) {
        return errorResponse(
          new GatewayError({
            message: "This key names no caller, so it has no budget or spend.",
            status: 404,
            type: "invalid_request_error",
            code: "no_caller",
          }),
          id,
        );
      }
      const { name, ...spend } = ledger.describe(account);
      return Response.json(
        { caller: name, ...spend, since: ledger.since },
        { headers: { "cache-control": "no-store", "x-request-id": id } },
      );
    }

    if (url.pathname === "/v1/models" && request.method === "GET") {
      return withCors(
        Response.json(
          {
            object: "list",
            data: router.listModels().map((model) => ({
              id: model.id,
              object: "model",
              created: 0,
              owned_by: "tinyrouter",
              tinyrouter: { kind: model.kind, targets: model.targets },
            })),
          },
          { headers: { "cache-control": "no-store", "x-request-id": id } },
        ),
        cors,
      );
    }

    const endpoint =
      request.method !== "POST"
        ? undefined
        : url.pathname === "/v1/chat/completions"
          ? "chat"
          : url.pathname === "/v1/responses"
            ? "responses"
            : undefined;
    if (endpoint === undefined) {
      return withCors(
        errorResponse(
          new GatewayError({
            message: "Endpoint not found.",
            status: 404,
            type: "invalid_request_error",
            code: "not_found",
          }),
          id,
        ),
        // As with a refused key: a shared endpoint shares the reason it said
        // no, or the browser reports CORS and the wrong thing gets debugged.
        shared,
      );
    }

    metrics.requestStarted();
    const startedAt = performance.now();
    let metricProvider = "none";
    let metricModel = "unknown";
    let metricStatus = "500";
    // The caller a front named, or else the key's own name. A gateway with
    // one key or none has nobody to charge, only metrics to count in.
    const account = caller?.caller ?? caller?.client;
    let reservation: Reservation | undefined;
    try {
      // Refused before the body is even read, let alone sent upstream. A call
      // already running is not stopped by this; what it costs is still owed.
      if (account !== undefined && !ledger.allows(account, config.server.require_budget)) {
        throw new GatewayError({
          message: ledger.hasBudget(account)
            ? "This caller's budget is exhausted, or held by its calls in flight."
            : "This caller has no budget set, and this gateway requires one.",
          status: 402,
          type: "insufficient_quota",
          code: "budget_exhausted",
        });
      }
      const raw = await readBody(request, config.server.max_body_bytes, config.server.body_timeout_ms);
      const parsed =
        endpoint === "chat" ? chatRequestSchema.safeParse(raw) : responsesRequestSchema.safeParse(raw);
      if (!parsed.success) {
        throw new GatewayError({
          message: parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`)
            .join("; "),
          status: 400,
          type: "invalid_request_error",
          code: "invalid_request",
        });
      }
      const routed = { endpoint, body: parsed.data } as RouteRequest;
      const input = routed.body;
      metricModel = input.model;
      // The call's worst case is held against the budget while it runs, so
      // calls started together cannot each spend what is left. It is settled
      // to what the call cost when its body ends, or released if it fails.
      if (account !== undefined && ledger.hasBudget(account)) {
        const worst = router.worstCase(routed);
        const held = ledger.reserve(account, worst);
        if (!held.ok) {
          throw new GatewayError({
            message:
              worst === undefined
                ? `This caller's budget is held by its calls in flight, and this call sets no ${endpoint === "responses" ? "max_output_tokens" : "max_tokens"} to bound what it could cost.`
                : `This call could cost up to ${worst} micro-dollars, and this caller has ${held.left} left that its calls in flight do not hold. A lower ${endpoint === "responses" ? "max_output_tokens" : "max_tokens"} may fit.`,
            status: 402,
            type: "insufficient_quota",
            code: "budget_exhausted",
          });
        }
        reservation = held.reservation;
      }
      const result = await router.serve(
        routed,
        request.signal,
        (charge) => {
          if (reservation !== undefined) reservation.settle(charge.cost);
          else if (account !== undefined && charge.cost !== undefined) ledger.charge(account, charge.cost);
          // Whoever bills from the ledger needs to know what it could not
          // charge, or charged only a guess at, and for whom; the metrics
          // alone cannot say who.
          if (charge.estimate !== undefined) {
            logger.log({
              level: "warn",
              event: "usage_estimated",
              request_id: id,
              provider: charge.target.providerId,
              model: charge.target.model,
              prompt_tokens: charge.estimate.prompt,
              completion_tokens: charge.estimate.completion,
              ...(charge.cost === undefined ? {} : { cost_microdollars: charge.cost }),
              ...callerFields(caller),
            });
          } else if (charge.usage === undefined) {
            logger.log({
              level: "warn",
              event: "usage_missing",
              request_id: id,
              provider: charge.target.providerId,
              model: charge.target.model,
              ...callerFields(caller),
            });
          }
        },
        { requirePrice: account !== undefined && ledger.hasBudget(account) },
      );
      metricProvider = result.target.providerId;
      metricModel = result.target.model;
      metricStatus = String(result.response.status);
      result.response.headers.set("x-request-id", id);
      result.response.headers.set("x-tinyrouter-provider", result.target.providerId);
      result.response.headers.set("x-tinyrouter-model", result.target.model);
      if (result.redactions > 0)
        result.response.headers.set("x-tinyrouter-redactions", String(result.redactions));
      if (result.cost !== undefined) result.response.headers.set("x-tinyrouter-cost", String(result.cost));
      logger.log({
        level: "info",
        event: "request_completed",
        request_id: id,
        requested_model: input.model,
        provider: result.target.providerId,
        model: result.target.model,
        status: result.response.status,
        stream: input.stream === true,
        ...(endpoint === "responses" ? { endpoint: "responses" } : {}),
        duration_ms: Math.round(performance.now() - startedAt),
        attempts: result.attempts,
        ...callerFields(caller),
        ...(result.cost === undefined ? {} : { cost_microdollars: result.cost }),
        ...(result.redactions > 0 ? { redactions: result.redactions } : {}),
      });
      return result.response;
    } catch (error) {
      // Nothing was served, so there is nothing to charge. A served answer
      // settles its own reservation when its body ends.
      reservation?.settle(undefined);
      if (error instanceof GatewayError) {
        metricStatus = String(error.status);
        logger.log({
          level: error.status >= 500 ? "error" : "warn",
          event: "request_failed",
          request_id: id,
          model: metricModel,
          status: error.status,
          error_type: error.type,
          duration_ms: Math.round(performance.now() - startedAt),
          attempts: error.attempts,
          ...callerFields(caller),
        });
        return errorResponse(error, id);
      }
      logger.log({
        level: "error",
        event: "request_failed",
        request_id: id,
        model: metricModel,
        status: 500,
        error_type: "unexpected_error",
        duration_ms: Math.round(performance.now() - startedAt),
      });
      return unknownErrorResponse(id);
    } finally {
      metrics.requestFinished({ provider: metricProvider, model: metricModel, status: metricStatus });
    }
  }

  return { fetch: handle, ledger, metrics, router };
}
