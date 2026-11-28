import { CircuitBreaker } from "./breaker.ts";
import type { TinyRouterConfig } from "./config.ts";
import { costMicros } from "./cost.ts";
import { clientClosedRequest, GatewayError } from "./errors.ts";
import { bytesToTokens, estimatePromptTokens, estimateResponsesPromptTokens } from "./estimate.ts";
import { createRouteFilterChain, filtersForProvider } from "./filters.ts";
import type { Metrics } from "./metrics.ts";
import { type ProviderAdapter, unsupportedEndpoint } from "./providers/provider.ts";
import { assertSupportedRequirements } from "./providers/requirements.ts";
import { withStallTimeout } from "./sse.ts";
import type {
  AttemptRecord,
  ChatCompletionRequest,
  ResolvedTarget,
  RoutedResponse,
  RouteRequest,
} from "./types.ts";
import {
  clientAskedForUsage,
  DEFAULT_DRAIN,
  type DrainBounds,
  observeUsage,
  requestUsage,
  type TokenUsage,
  withoutUsageFrames,
} from "./usage.ts";

export type Fetch = (request: Request) => Promise<Response>;
export type Wait = (ms: number, signal: AbortSignal) => Promise<void>;

// What one served answer came to, settled once its body has ended. cost is
// undefined when the target has no price, or when the body reported no usage
// and there was nothing to estimate from: unknown, which is not the same as
// free.
export interface Charge {
  target: ResolvedTarget;
  // As the provider reported it.
  usage: TokenUsage | undefined;
  // Set only when usage is not: a stream that ended before its usage frame,
  // having passed some generated text, is charged what that text and the
  // prompt are guessed to have cost.
  estimate?: TokenUsage;
  cost: number | undefined;
}

export function parseRetryAfter(headers: Headers, now: number): number | undefined {
  const msHeader = headers.get("retry-after-ms");
  if (msHeader !== null) {
    const ms = Number(msHeader);
    if (Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  }
  const header = headers.get("retry-after");
  if (header === null) return undefined;
  const seconds = Number(header);
  // A numeric value is a duration in seconds; a negative one is malformed and
  // must not fall through to date parsing, which would read it as a year.
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

// The provider's Retry-After wins when it is longer than the computed step;
// either way the wait never exceeds maxMs, so a hostile Retry-After cannot
// hold a client request hostage. Jitter keeps concurrent retries apart.
export function retryBackoffMs(options: {
  attempt: number;
  initialMs: number;
  maxMs: number;
  retryAfterMs?: number | undefined;
  random?: () => number;
}): number {
  const step = Math.min(options.maxMs, options.initialMs * 2 ** options.attempt);
  const random = options.random ?? Math.random;
  const jittered = step === 0 ? 0 : Math.round(step / 2 + random() * (step / 2));
  return Math.min(options.maxMs, Math.max(jittered, options.retryAfterMs ?? 0));
}

// Resolves early when the signal aborts so a disconnected client never keeps
// the gateway sleeping; the caller checks the signal after waiting.
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

// Applies to every response with a body, streaming or not: a passthrough
// adapter hands back the upstream body unread, so a provider can stall
// part-way through a plain JSON response just as easily as an SSE one.
function watchStall(
  response: Response,
  timeoutMs: number,
  controller: AbortController,
  onStall: () => void,
): Response {
  if (response.body === null) return response;
  const sse = (response.headers.get("content-type") ?? "").startsWith("text/event-stream");
  const body = withStallTimeout(
    response.body,
    timeoutMs,
    () => {
      onStall();
      controller.abort(new Error(`Provider sent no data for ${timeoutMs}ms.`));
    },
    { sse },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function splitTarget(target: string): ResolvedTarget {
  const slash = target.indexOf("/");
  return {
    providerId: target.slice(0, slash),
    model: target.slice(slash + 1),
    label: target,
  };
}

// An attempt that produced nothing to serve, whichever way it failed: the
// provider answered with an error status, or never usefully answered at all.
interface AttemptFailure {
  error: GatewayError;
  // Whether this failure may be retried or fallen back from at all.
  canMove: boolean;
  durationMs: number;
  // Present only when the provider answered with a status line.
  status?: number;
  metricStatus: string;
  retryAfterMs?: number | undefined;
}

function attemptOutcome(options: { canRetry: boolean; hasFallback: boolean }): AttemptRecord["outcome"] {
  if (options.canRetry) return "retry";
  if (options.hasFallback) return "fallback";
  return "error";
}

function failureWithAttempts(error: GatewayError, attempts: AttemptRecord[]): GatewayError {
  return new GatewayError({
    message: error.message,
    status: error.status,
    type: error.type,
    ...(error.code === undefined ? {} : { code: error.code }),
    ...(error.param === undefined ? {} : { param: error.param }),
    retryable: error.retryable,
    ...(error.details === undefined ? {} : { details: error.details }),
    attempts,
    cause: error,
  });
}

function promptEstimate(request: RouteRequest): number {
  return request.endpoint === "chat"
    ? estimatePromptTokens(request.body)
    : estimateResponsesPromptTokens(request.body);
}

export class Router {
  // Filters are scoped per provider, so each provider gets its own chain,
  // compiled once at construction.
  private readonly filterChains: Map<string, ReturnType<typeof createRouteFilterChain>>;
  private readonly breaker: CircuitBreaker;

  constructor(
    private readonly config: TinyRouterConfig,
    private readonly adapters: Map<string, ProviderAdapter>,
    private readonly metrics: Metrics,
    private readonly fetchFn: Fetch = fetch,
    private readonly waitFn: Wait = abortableSleep,
    breaker: CircuitBreaker = new CircuitBreaker(config.routing.circuit_breaker),
    private readonly drain: DrainBounds = DEFAULT_DRAIN,
  ) {
    this.filterChains = new Map(
      [...adapters.keys()].map((id) => [id, createRouteFilterChain(filtersForProvider(config.filters, id))]),
    );
    this.breaker = breaker;
  }

  resolve(modelOrAlias: string): ResolvedTarget[] {
    const route = this.config.routes[modelOrAlias];
    if (route !== undefined) return route.map(splitTarget);

    const slash = modelOrAlias.indexOf("/");
    if (slash < 1 || slash === modelOrAlias.length - 1) {
      throw new GatewayError({
        message: `Unknown model or route '${modelOrAlias}'.`,
        status: 404,
        type: "model_not_found",
        code: "model_not_found",
      });
    }
    const target = splitTarget(modelOrAlias);
    if (!this.adapters.has(target.providerId)) {
      throw new GatewayError({
        message: `Unknown provider '${target.providerId}'.`,
        status: 404,
        type: "model_not_found",
        code: "provider_not_found",
      });
    }
    return [target];
  }

  // Answered from the breaker at the moment it is asked, never stored: a
  // circuit closes when its cooldown elapses rather than by an event, so a
  // value cached earlier would report a provider as cooling after it recovered.
  circuitStates(): { enabled: boolean; providers: Array<{ id: string; open: boolean }> } {
    return {
      enabled: this.breaker.enabled,
      providers: [...this.adapters.keys()].map((id) => ({ id, open: this.breaker.isOpen(id) })),
    };
  }

  // The most a request could cost on any priced target of its route, in
  // micro-dollars: its prompt, estimated, at the input price, plus its output
  // limit at the output price. The limit is the request's max_tokens (or
  // max_completion_tokens), else the price's max_output_tokens, else an
  // Anthropic provider's default_max_tokens, which it sends in the request's
  // place. undefined when a priced target has none of these, since nothing
  // then bounds what it could cost. Unpriced targets are left out: a caller
  // with a budget is never routed to them.
  worstCaseMicros(input: ChatCompletionRequest): number | undefined {
    return this.worstCase({ endpoint: "chat", body: input });
  }

  worstCase(request: RouteRequest): number | undefined {
    const input = request.body;
    const requested =
      request.endpoint === "responses"
        ? (request.body.max_output_tokens ?? undefined)
        : typeof request.body.max_completion_tokens === "number"
          ? request.body.max_completion_tokens
          : typeof request.body.max_tokens === "number"
            ? request.body.max_tokens
            : undefined;
    const prompt = promptEstimate(request);
    let worst = 0;
    for (const target of this.resolve(input.model)) {
      const provider = this.config.providers[target.providerId];
      const price = provider?.prices[target.model];
      if (provider === undefined || price === undefined) continue;
      const output =
        requested ??
        price.max_output_tokens ??
        (provider.type === "anthropic" ? provider.default_max_tokens : undefined);
      if (output === undefined) return undefined;
      worst = Math.max(worst, prompt * price.input + output * price.output);
    }
    return Math.ceil(worst);
  }

  listModels(): Array<{ id: string; targets: string[]; kind: "route" | "target" }> {
    const aliases = Object.entries(this.config.routes).map(([id, targets]) => ({
      id,
      targets: [...targets],
      kind: "route" as const,
    }));
    const targets = [...new Set(Object.values(this.config.routes).flat())]
      .sort()
      .map((id) => ({ id, targets: [id], kind: "target" as const }));
    return [...aliases, ...targets].sort((a, b) => a.id.localeCompare(b.id));
  }

  route(
    input: ChatCompletionRequest,
    callerSignal: AbortSignal,
    // Called exactly once for the answer that is served, when its body ends -
    // before route returns for a completion, later for a stream.
    onCharge?: (charge: Charge) => void,
    // A caller with a budget can only be held to it by targets that have a
    // price: anything else would be spend the budget never sees.
    options: { requirePrice?: boolean } = {},
  ): Promise<RoutedResponse> {
    return this.serve({ endpoint: "chat", body: input }, callerSignal, onCharge, options);
  }

  // Either endpoint. A Responses request gets the same routing as a chat
  // completion - retries, fallbacks, filters, budgets and charges - and only
  // targets whose adapter speaks the Responses API are tried for it.
  async serve(
    request: RouteRequest,
    callerSignal: AbortSignal,
    onCharge?: (charge: Charge) => void,
    options: { requirePrice?: boolean } = {},
  ): Promise<RoutedResponse> {
    const targets = this.resolve(request.body.model);
    const attempts: AttemptRecord[] = [];
    const filteredByProvider = new Map<string, { request: RouteRequest; redactions: number }>();
    let lastError: GatewayError | undefined;
    let blockError: GatewayError | undefined;
    // An open circuit demotes a target to a last resort rather than removing
    // it. Healthy targets are tried first, so a provider that is down costs
    // nothing while another can serve - but a request is never failed with an
    // untried target left over, whatever eliminated the others.
    // Partitioned in one pass: reading the circuit twice per target would let
    // a cooldown expiring between the reads drop it from both groups, losing a
    // usable target entirely.
    const healthy: ResolvedTarget[] = [];
    const cooling: ResolvedTarget[] = [];
    for (const candidate of targets) {
      (this.breaker.isOpen(candidate.providerId) ? cooling : healthy).push(candidate);
    }
    const ordered = [...healthy, ...cooling];
    // The threshold counts failing requests, not failing attempts: retries of
    // one request are one piece of evidence about a provider, so they must not
    // trip a breaker on their own.
    const blamed = new Set<string>();
    const blame = (providerId: string) => {
      if (blamed.has(providerId)) return;
      blamed.add(providerId);
      this.breaker.recordFailure(providerId);
    };

    for (const [targetIndex, target] of ordered.entries()) {
      const adapter = this.adapters.get(target.providerId);
      if (adapter === undefined) continue;

      // Skipped like a target that cannot represent the request: before any
      // network call, not retried, and saying nothing about the next target.
      if (
        options.requirePrice === true &&
        this.config.providers[target.providerId]?.prices[target.model] === undefined
      ) {
        blockError = new GatewayError({
          message: "This caller has a budget, and no target on this route has a price to hold it to.",
          status: 400,
          type: "invalid_request_error",
          code: "unpriced_target",
        });
        attempts.push({
          target: target.label,
          attempt: 1,
          durationMs: 0,
          outcome: "unsupported",
          errorType: blockError.type,
          errorCode: "unpriced_target",
        });
        continue;
      }

      // Filter before contacting the provider, and outside the attempt loop:
      // a block means this target may not receive this content, so the target
      // is skipped like an unusable one rather than failing the whole request.
      // A filter scoped to one provider must not veto the others.
      let filtered = filteredByProvider.get(target.providerId);
      if (filtered === undefined) {
        const chain = this.filterChains.get(target.providerId);
        if (chain === undefined) {
          // Fail closed: a provider with no chain must never receive content
          // that the configuration says should have been filtered.
          throw new GatewayError({
            message: `No filter chain configured for provider '${target.providerId}'.`,
            status: 500,
            type: "api_error",
          });
        }
        const filterStartedAt = performance.now();
        try {
          filtered = chain(request);
        } catch (caught) {
          if (!(caught instanceof GatewayError)) throw caught;
          blockError = caught;
          attempts.push({
            target: target.label,
            attempt: 1,
            durationMs: Math.round(performance.now() - filterStartedAt),
            outcome: "blocked",
            errorType: caught.type,
          });
          continue;
        }
        filteredByProvider.set(target.providerId, filtered);
      }
      const prompt = filtered.request;
      const redacted = filtered.redactions > 0 ? { redactions: filtered.redactions } : {};
      // What goes upstream asks for usage on a stream, unless the operator
      // said this server cannot take the field. The adapters translate it,
      // so for Anthropic and Gemini it only decides whether they emit the
      // usage frame.
      const providerConfig = this.config.providers[target.providerId];
      // A Responses stream always reports usage in its completed event.
      const sent: RouteRequest =
        prompt.endpoint === "responses" ||
        (providerConfig?.type === "openai-compatible" && providerConfig.stream_usage === "forward")
          ? prompt
          : { endpoint: "chat", body: requestUsage(prompt.body) };
      const stream = prompt.body.stream === true;

      let unsupported: GatewayError | undefined;
      for (let retry = 0; retry <= this.config.routing.retries; retry += 1) {
        const startedAt = performance.now();
        const attemptNumber = retry + 1;
        const hasRetry = retry < this.config.routing.retries;
        const hasFallback = targetIndex < ordered.length - 1;
        let timedOut = false;
        const controller = new AbortController();
        // Once the provider has accepted the request it generates the answer,
        // and bills it, whether or not the client stays. Leaving no longer
        // aborts it then: its body is read on, within the drain bounds, so
        // what it cost is seen and charged.
        let accepted = false;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const onCallerAbort = () => {
          if (!accepted) {
            controller.abort(callerSignal.reason);
            return;
          }
          drainTimer = setTimeout(
            () => controller.abort(new Error("Stopped reading an answer the client left.")),
            this.drain.ms,
          );
        };
        if (callerSignal.aborted) controller.abort(callerSignal.reason);
        else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`Provider response timeout after ${adapter.timeoutMs}ms.`));
        }, adapter.timeoutMs);

        // Both ways an attempt can fail settle into this, so one path below
        // records, retries, and falls back from either of them.
        let failure: AttemptFailure;
        try {
          if (callerSignal.aborted) throw clientClosedRequest();
          let upstreamRequest: Request;
          try {
            if (sent.endpoint === "chat") {
              assertSupportedRequirements(sent.body, adapter.type);
              upstreamRequest = adapter.createRequest(sent.body, target.model, controller.signal);
            } else {
              if (adapter.responses === undefined) throw unsupportedEndpoint(adapter.type, "/v1/responses");
              upstreamRequest = adapter.responses.createRequest(sent.body, target.model, controller.signal);
            }
          } catch (caught) {
            // Content and output requirements follow the same rule: skip a
            // target whose adapter cannot preserve them, before any network
            // call. This catch deliberately excludes upstream HTTP errors.
            // Retrying the same translation would fail identically.
            if (
              !(caught instanceof GatewayError) ||
              (caught.code !== "unsupported_content" &&
                caught.code !== "unsupported_parameter" &&
                caught.code !== "unsupported_endpoint")
            ) {
              throw caught;
            }
            clearTimeout(timer);
            unsupported = caught;
            break;
          }
          const upstreamResponse = await this.fetchFn(upstreamRequest);
          const durationMs = Math.round(performance.now() - startedAt);

          if (upstreamResponse.ok) {
            accepted = true;
            const normalized =
              sent.endpoint === "chat"
                ? await adapter.normalizeResponse(upstreamResponse, sent.body, target.model)
                : (adapter.responses?.normalizeResponse(upstreamResponse, sent.body) ?? upstreamResponse);
            clearTimeout(timer);
            const price = this.config.providers[target.providerId]?.prices[target.model];
            let charge: Charge | undefined;
            // The header timeout is done, but the body is still arriving:
            // hold the provider to the same budget for every gap in it, and
            // count the tokens it reports on the way past.
            let stalled = false;
            const served = observeUsage(
              watchStall(normalized, adapter.timeoutMs, controller, () => {
                stalled = true;
              }),
              (usage) => {
                this.metrics.tokens(
                  { provider: target.providerId, model: target.model, kind: "prompt" },
                  usage.prompt,
                );
                this.metrics.tokens(
                  { provider: target.providerId, model: target.model, kind: "completion" },
                  usage.completion,
                );
              },
              (ended, usage, seen) => {
                clearTimeout(drainTimer);
                // A client that leaves while a completion is being read aborts
                // the upstream body, which surfaces as a failed read. That is
                // the client's doing, not the provider's.
                const end = ended === "failed" && callerSignal.aborted && !stalled ? "cancelled" : ended;
                // Whatever became of the body, the provider generated - and
                // charged for - what it reported, so it is charged on.
                // No usage is never priced as free. It is counted, so an
                // operator can see how much went uncharged, and the charge
                // says so.
                if (usage === undefined) {
                  this.metrics.usageMissing({ provider: target.providerId, model: target.model });
                }
                // A stream that stopped short of its usage frame still
                // generated what it passed, and the provider bills that and
                // the prompt. Charged as an estimate, and counted as one,
                // rather than as nothing - which is also what a caller
                // leaving just before the end would otherwise be charged.
                const cut = end !== "completed" || stalled;
                const estimate =
                  usage === undefined && cut && seen.completionBytes > 0
                    ? {
                        prompt: promptEstimate(prompt),
                        cached: 0,
                        completion: bytesToTokens(seen.completionBytes),
                      }
                    : undefined;
                const billed = usage ?? estimate;
                charge = {
                  target,
                  usage,
                  ...(estimate === undefined ? {} : { estimate }),
                  cost: billed === undefined || price === undefined ? undefined : costMicros(billed, price),
                };
                if (estimate !== undefined) {
                  this.metrics.usageEstimated({ provider: target.providerId, model: target.model });
                }
                if (charge.cost !== undefined) {
                  this.metrics.cost({ provider: target.providerId, model: target.model }, charge.cost);
                }
                onCharge?.(charge);
                // The status line went out long ago, so this is the only place
                // a stalled or broken body is visible to an operator.
                this.metrics.responseBody({
                  provider: target.providerId,
                  model: target.model,
                  outcome: end === "completed" && stalled ? "stalled" : end,
                });
                // Health is settled by the body, not the headers. A provider
                // that answers at once and then hangs costs a client strictly
                // more than one that never answers, so it cannot be the case
                // that escapes being demoted.
                if (end === "failed" || (end === "completed" && stalled)) {
                  blame(target.providerId);
                  return;
                }
                // A client that leaves is not evidence either way. Content
                // having arrived does not prove the provider was still working
                // when the reader gave up: one that sends a token and then
                // hangs looks exactly like one the reader simply stopped, and
                // crediting that would clear the strikes of the provider the
                // breaker exists to demote. The cost of being conservative is
                // that a stream nobody finishes cannot clear an earlier
                // failure either.
                if (end === "cancelled") return;
                // A delivered response clears earlier failures, but not one
                // this same request caused: a provider whose first attempt
                // always fails and whose retry always works would otherwise
                // absolve itself every time and never be demoted.
                if (!blamed.has(target.providerId)) this.breaker.recordSuccess(target.providerId);
              },
              this.drain,
            );
            const succeeded = () => {
              attempts.push({
                target: target.label,
                attempt: attemptNumber,
                status: upstreamResponse.status,
                durationMs,
                outcome: "success",
                ...redacted,
              });
              this.metrics.attempt({
                provider: target.providerId,
                model: target.model,
                status: String(upstreamResponse.status),
              });
            };
            if (stream) {
              succeeded();
              // Usage is watched for above, then taken back out for a client
              // that never asked, so it sees what it would have without it.
              const response =
                prompt.endpoint === "responses" || clientAskedForUsage(prompt.body)
                  ? served
                  : withoutUsageFrames(served);
              return { response, target, attempts, redactions: filtered.redactions };
            }
            // A completion is read in full before anything is sent, so its
            // cost is known in time for a header, and a body that stalls or
            // breaks is answered with an error status instead of a truncated
            // 200. It is not retried or fallen back from: the provider has
            // already been paid for an answer, and asking again would pay
            // twice.
            let body: ArrayBuffer | undefined;
            let readError: unknown;
            try {
              body = await served.arrayBuffer();
            } catch (caught) {
              readError = caught;
            }
            succeeded();
            if (callerSignal.aborted && !stalled) {
              throw failureWithAttempts(clientClosedRequest(readError), attempts);
            }
            if (body === undefined || stalled) {
              throw failureWithAttempts(
                new GatewayError({
                  message: stalled
                    ? `Provider '${target.providerId}' stopped sending its response for ${adapter.timeoutMs}ms.`
                    : `Provider '${target.providerId}' broke off its response.`,
                  status: stalled ? 504 : 502,
                  type: stalled ? "provider_timeout_error" : "provider_error",
                  ...(readError === undefined ? {} : { cause: readError }),
                }),
                attempts,
              );
            }
            const cost = (charge as Charge | undefined)?.cost;
            return {
              response: new Response(body, {
                status: served.status,
                statusText: served.statusText,
                headers: served.headers,
              }),
              target,
              attempts,
              redactions: filtered.redactions,
              ...(cost === undefined ? {} : { cost }),
            };
          }

          // The error body is still arriving, so the timer has to keep running
          // until it is read: a provider can send an error status and then go
          // silent. If it fires, the abort fails the read and the error is
          // classified from the status alone.
          const error = await adapter.parseError(upstreamResponse);
          clearTimeout(timer);
          const canMove = this.config.routing.retry_statuses.includes(upstreamResponse.status);
          // A server error is a provider failure whether or not the operator
          // wants it retried. A 4xx is the client's problem and proves the
          // provider is alive, so it clears earlier failures - unless this
          // request already blamed it, which that answer does not undo.
          if (canMove || upstreamResponse.status >= 500) blame(target.providerId);
          else if (!blamed.has(target.providerId)) this.breaker.recordSuccess(target.providerId);
          failure = {
            error,
            canMove,
            durationMs,
            status: upstreamResponse.status,
            metricStatus: String(upstreamResponse.status),
            retryAfterMs: parseRetryAfter(upstreamResponse.headers, Date.now()),
          };
        } catch (caught) {
          clearTimeout(timer);
          if (caught instanceof GatewayError && caught.attempts !== undefined) throw caught;
          // The caller gave up. That says nothing about the provider, so it
          // must not be counted against its health or its attempt counters,
          // and there is nobody left to retry or fall back for.
          if (callerSignal.aborted && !timedOut) {
            attempts.push({
              target: target.label,
              attempt: attemptNumber,
              durationMs: Math.round(performance.now() - startedAt),
              outcome: "error",
              errorType: "client_closed_request",
            });
            throw failureWithAttempts(clientClosedRequest(caught), attempts);
          }
          const durationMs = Math.round(performance.now() - startedAt);
          const error =
            caught instanceof GatewayError
              ? caught
              : new GatewayError({
                  message: timedOut
                    ? `Provider '${target.providerId}' timed out before completing its response.`
                    : `Could not reach provider '${target.providerId}'.`,
                  status: timedOut ? 504 : 502,
                  type: timedOut ? "provider_timeout_error" : "provider_error",
                  retryable: true,
                  cause: caught,
                });
          if (error.retryable) blame(target.providerId);
          failure = {
            error,
            canMove: error.retryable,
            durationMs,
            metricStatus: timedOut
              ? "timeout"
              : caught instanceof GatewayError
                ? String(error.status)
                : "network_error",
          };
        }

        lastError = failure.error;
        const willRetry = failure.canMove && hasRetry;
        const backoffMs = willRetry
          ? retryBackoffMs({
              attempt: retry,
              initialMs: this.config.routing.backoff_initial_ms,
              maxMs: this.config.routing.backoff_max_ms,
              retryAfterMs: failure.retryAfterMs,
            })
          : 0;
        attempts.push({
          target: target.label,
          attempt: attemptNumber,
          ...(failure.status === undefined ? {} : { status: failure.status }),
          durationMs: failure.durationMs,
          outcome: attemptOutcome({ canRetry: willRetry, hasFallback: failure.canMove && hasFallback }),
          errorType: failure.error.type,
          ...(backoffMs > 0 ? { retryDelayMs: backoffMs } : {}),
          ...redacted,
        });
        this.metrics.attempt({
          provider: target.providerId,
          model: target.model,
          status: failure.metricStatus,
        });
        if (!failure.canMove) throw failureWithAttempts(failure.error, attempts);
        if (!willRetry) break;
        if (backoffMs > 0) {
          await this.waitFn(backoffMs, callerSignal);
          // The client gave up while the gateway was waiting to retry. The
          // provider's error is real and already counted against it, but it
          // is not what became of this request.
          if (callerSignal.aborted) {
            throw failureWithAttempts(clientClosedRequest(failure.error), attempts);
          }
        }
      }

      if (unsupported !== undefined) {
        blockError = unsupported;
        attempts.push({
          target: target.label,
          attempt: 1,
          durationMs: 0,
          outcome: "unsupported",
          errorType: unsupported.type,
          ...(unsupported.code === undefined ? {} : { errorCode: unsupported.code }),
          ...(unsupported.param === undefined ? {} : { parameter: unsupported.param }),
        });
      }
    }

    // A real provider failure outranks a block: if another target actually
    // tried and failed, that is the honest outcome to report.
    throw failureWithAttempts(
      lastError ??
        blockError ??
        new GatewayError({
          message: "No configured provider could serve this request.",
          status: 503,
          type: "service_unavailable",
        }),
      attempts,
    );
  }
}
