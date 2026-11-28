# Operations

[← TinyRouter](../README.md) · [Configuration](configuration.md) · [Routing](routing.md) · [Operations](operations.md) · [Development](development.md)

| Endpoint | Authentication | Purpose |
| --- | --- | --- |
| `POST /v1/chat/completions` | Configured bearer token | Inference |
| `POST /v1/responses` | Configured bearer token | Inference, OpenAI Responses API ([routing](routing.md#responses-api)) |
| `GET /v1/models` | Configured bearer token | Routes and referenced targets |
| `GET /v1/budget` | Configured bearer token | The caller's own budget left and spend |
| `GET /healthz` | None | Process health |
| `GET /readyz` | None, or `api_key` | Configuration readiness |
| `GET /metrics` | None, or `api_key` | Prometheus metrics |
| `GET /admin/callers` | `admin_key` | Each caller's spend and budget |
| `PUT /admin/callers/{name}` | `admin_key` | Set a caller's budget left |
| `DELETE /admin/callers/{name}` | `admin_key` | Forget a caller |

`/readyz` and `/metrics` are open by default, which is the usual arrangement for a scrape target and for container probes. They are not nothing, though: together they disclose which providers you use, which models, roughly what you spend, and which provider is failing right now. `server.host` therefore defaults to `127.0.0.1`, so a fresh install is not reachable from the network until you say it should be, and `server.protect_observability: true` puts `/readyz` and `/metrics` behind `api_key` for deployments that do listen more widely. Prometheus sends the key with `authorization` in its scrape config. `/healthz` is never gated — it reports only that the process is alive, and a probe cannot carry a credential.

`/readyz` verifies that configuration and provider adapters loaded. It deliberately does not send paid health-check requests to providers.

`/metrics` reports request and attempt counters, plus `tinyrouter_tokens_total{provider,model,kind}` for the tokens providers report, so spend can be attributed per model without a database. Tokens are counted as the response passes through, never by altering it.

`tinyrouter_cost_microdollars_total{provider,model}` adds up the cost of answers from [priced](configuration.md#prices-and-cost) targets. It is by target only, never by caller, for the same reason the request counters are: callers' names and spend are not for anyone who can reach the port.

`tinyrouter_response_bodies_total{provider,model,outcome}` records how each response body ended — `completed`, `stalled`, `failed`, or `cancelled`. The status line is sent before any of that is known, so a provider that answers `200` and then hangs looks healthy in the request and attempt counters; this is where that shows up, and it is the same signal the circuit breaker acts on.

`ui/` holds a single-file status page that reads these endpoints and shows provider health, circuit state, token counts and route order. It is a static HTML file with no build step and no dependencies, compiled into nothing and imported by nothing — see [ui/README.md](../ui/README.md). It needs `server.allow_origin` set, and no API key for anything but the route list.

`tinyrouter_circuit_open{provider}` is `1` while the breaker has a provider demoted and `0` otherwise, read from the breaker at scrape time rather than stored — a circuit closes when its cooldown elapses, not on an event. Every configured provider gets a series, since an absent one is indistinguishable from a scrape that never happened. `/readyz` carries the same state as `circuit_breaker: { enabled, open: [...] }` for a quick look without a scraper. Readiness itself stays `ready` while a provider is cooling: demoted is not removed, the gateway still serves, and flipping it would pull the process out of rotation over something that is not an outage.

## Usage and cost

Completions always report usage. Streams report it only when asked, so **TinyRouter asks on every stream**: each one goes upstream with `stream_options.include_usage: true`, whatever the client sent. When the client did not ask, the usage-only frame before `[DONE]` and the `"usage": null` OpenAI adds to every other chunk are taken back out, so it receives what it would have without the flag; frames that do not mention usage, comments and keepalives included, pass through byte for byte. Usage a provider sends beside content without being asked is left alone. TinyRouter reports what it observes rather than estimating: counts that are not whole non-negative numbers are discarded, 
A client that leaves after a provider has started answering does not stop the answer upstream: the provider goes on generating it, and billing for it, and reports what it all came to at the end. So TinyRouter keeps reading the body for that usage and charges it, whether the answer was a stream or a completion. This also means a caller cannot get an answer free by disconnecting just before the usage frame. Reading on stops after two minutes or 8 MiB, whichever comes first, and `timeout_ms` still bounds each gap. Past either bound the body is let go and charged as below. Its `tinyrouter_response_bodies_total` outcome is `cancelled` either way.

A stream that stopped before its usage frame, because the provider cut it or because reading on hit a bound, is charged an estimate if it passed any generated text. The estimate is the prompt's text, plus 4 per message and 1,500 per image or other non-text part, and the generated text in its deltas (content, reasoning, refusals, tool-call names and arguments), each at four UTF-8 bytes a token. That is close for English and code, and high for scripts that take three bytes a character. It is counted in `tinyrouter_usage_estimated_total{provider,model}`, added to the cost metric and the caller's spend, and logged as a `usage_estimated` warning with the estimated `prompt_tokens`, `completion_tokens` and `cost_microdollars`. These estimates are guesses. Reconcile them against the provider's invoice if that matters.

Any other body that ends with no usage is never priced at zero: a stream that passed no text, a completion the provider broke off, or a stream that ended cleanly without reporting usage. It is counted in `tinyrouter_usage_missing_total{provider,model}`, which also counts the estimated ones, and logged as a `usage_missing` warning with the request id and caller, so what went uncharged can be seen and reconciled. The Anthropic and Gemini adapters report no usage for a stream cut off before its final counts, rather than the partial ones they had. An `openai-compatible` server that rejects `stream_options` can be given `stream_usage: forward`, which sends only what the client sent; its streams then land in `usage_missing` unless the client asked or the server reports usage unasked.

## Admin API

Served only when `server.admin_key` is set, and only to that key. **Keep it on loopback**, or behind something that lets only your own control plane reach it: it sets budgets and reads every caller's spend. TinyRouter logs `admin_exposed` at startup when `admin_key` is set and the host is not loopback. It is never shared with a browser.

All amounts are integer micro-dollars. Spend comes from [prices](configuration.md#prices-and-cost) and provider-reported usage, charged to the caller a trusted front named or the matching key's name. It is held in memory only.

`GET /admin/callers` returns every caller with spend or a budget:

```json
{
  "boot_id": "6f1c…",
  "since": "2026-11-28T10:00:00.000Z",
  "callers": [{ "name": "sandbox-1", "spent_microdollars": 41250, "budget_left_microdollars": 958750, "reserved_microdollars": 0 }]
}
```

`spent_microdollars` counts up from `since`, when this process started. `boot_id` is new on every start, so a reader polling every minute can charge the difference since its last read, and on a new `boot_id` knows the counts started again from zero rather than that nobody spent anything. Spend between the last read and a restart is lost.

`PUT /admin/callers/{name}` with `{"budget_left_microdollars": 1000000}` sets what a caller has left, replacing the previous value; each answer it is charged for comes off it. `null` removes the budget. It returns the caller as listed above. Setting is idempotent, so a retried request cannot add a budget twice. Anything charged between a read and the next set is still counted in spend, so a reader that keeps the balance charges it on its next read.

`DELETE /admin/callers/{name}` forgets a caller's spend and budget, answering `204` whether or not it was known. Read its spend first.

A caller with a budget has each call's worst case **reserved** when the call starts. The reserve is held against what is left while the call runs, then settled to what the call actually cost when its body ends, which releases the rest. A call that fails reserves nothing in the end. So calls started together cannot each spend what only one of them could. `reserved_microdollars` is what the caller's calls in flight hold right now. `budget_left_microdollars` does not include it: it is still the budget less what has been charged, so `PUT` keeps meaning what it did.

A call's worst case is its estimated prompt at the `input` price plus its output limit at the `output` price, taking the most expensive priced target on its route. The prompt is estimated at four UTF-8 bytes a token (see [Usage and cost](#usage-and-cost)). The output limit is the first of these that applies:

1. the request's `max_completion_tokens` or `max_tokens`;
2. the price's [`max_output_tokens`](configuration.md#prices-and-cost);
3. for an `anthropic` provider, its `default_max_tokens`, which it sends upstream in the request's place.

**A request with none of these has nothing to bound what it could cost, so it reserves everything the caller has left and runs alone.** While it runs, the caller's other calls are refused. Its overshoot is at most that one call, as it was before reservations. Clients that send no `max_tokens`, such as most coding agents, can run several calls at once if every priced model on their routes has a `max_output_tokens`.

A call is refused with `402` before anything goes upstream when nothing is left or its worst case does not fit in what is left:

```json
{ "error": { "message": "This call could cost up to 1005 micro-dollars, and this caller has 100 left that its calls in flight do not hold. A lower max_tokens may fit.", "type": "insufficient_quota", "code": "budget_exhausted" } }
```

A call already running is never stopped. It finishes, and what it costs is charged. A budget stays at or above zero as long as the prompt estimate holds and `max_output_tokens` is the model's real limit. It can still end slightly below zero when a prompt is under-estimated, or when a `PUT` lowers a budget below what calls in flight hold. A caller with a budget is routed only to priced targets, since anything else would be spend the budget never sees; a route with none answers `400 unpriced_target`.

`GET /v1/budget` gives a caller its own figures, so a client can stop before it is refused rather than learn from a `402`. The caller is the one its key or trusted front names, never one from the request:

```json
{ "caller": "sandbox-1", "spent_microdollars": 41250, "budget_left_microdollars": 958750, "reserved_microdollars": 0, "since": "2026-11-28T10:00:00.000Z" }
```

`budget_left_microdollars` is `null` when no budget is set. A key that names no caller (a single `api_key`, or an open gateway) gets `404 no_caller`.

TinyRouter logs a warning at startup when `server.api_key` is unset and the host is not loopback — that combination leaves `/v1` endpoints open to anyone who can reach the address. On SIGINT or SIGTERM it drains in-flight requests, including active streams, for up to ten seconds before closing the remaining connections.

TinyRouter does not terminate TLS. Put it behind a trusted reverse proxy when it is reachable outside a private machine or network. Protect the metrics endpoint separately if operational metadata is sensitive in your environment.
