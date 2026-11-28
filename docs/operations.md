# Operations

[← TinyRouter](../README.md) · [Configuration](configuration.md) · [Routing](routing.md) · [Operations](operations.md) · [Development](development.md)

| Endpoint | Authentication | Purpose |
| --- | --- | --- |
| `POST /v1/chat/completions` | Configured bearer token | Inference |
| `GET /v1/models` | Configured bearer token | Routes and referenced targets |
| `GET /healthz` | None | Process health |
| `GET /readyz` | None, or `api_key` | Configuration readiness |
| `GET /metrics` | None, or `api_key` | Prometheus metrics |

`/readyz` and `/metrics` are open by default, which is the usual arrangement for a scrape target and for container probes. They are not nothing, though: together they disclose which providers you use, which models, roughly what you spend, and which provider is failing right now. `server.host` therefore defaults to `127.0.0.1`, so a fresh install is not reachable from the network until you say it should be, and `server.protect_observability: true` puts `/readyz` and `/metrics` behind `api_key` for deployments that do listen more widely. Prometheus sends the key with `authorization` in its scrape config. `/healthz` is never gated — it reports only that the process is alive, and a probe cannot carry a credential.

`/readyz` verifies that configuration and provider adapters loaded. It deliberately does not send paid health-check requests to providers.

`/metrics` reports request and attempt counters, plus `tinyrouter_tokens_total{provider,model,kind}` for the tokens providers report, so spend can be attributed per model without a database. Tokens are counted as the response passes through, never by altering it.

`tinyrouter_cost_microdollars_total{provider,model}` adds up the cost of answers from [priced](configuration.md#prices-and-cost) targets. It is by target only, never by caller, for the same reason the request counters are: callers' names and spend are not for anyone who can reach the port.

`tinyrouter_response_bodies_total{provider,model,outcome}` records how each response body ended — `completed`, `stalled`, `failed`, or `cancelled`. The status line is sent before any of that is known, so a provider that answers `200` and then hangs looks healthy in the request and attempt counters; this is where that shows up, and it is the same signal the circuit breaker acts on.

`ui/` holds a single-file status page that reads these endpoints and shows provider health, circuit state, token counts and route order. It is a static HTML file with no build step and no dependencies, compiled into nothing and imported by nothing — see [ui/README.md](../ui/README.md). It needs `server.allow_origin` set, and no API key for anything but the route list.

`tinyrouter_circuit_open{provider}` is `1` while the breaker has a provider demoted and `0` otherwise, read from the breaker at scrape time rather than stored — a circuit closes when its cooldown elapses, not on an event. Every configured provider gets a series, since an absent one is indistinguishable from a scrape that never happened. `/readyz` carries the same state as `circuit_breaker: { enabled, open: [...] }` for a quick look without a scraper. Readiness itself stays `ready` while a provider is cooling: demoted is not removed, the gateway still serves, and flipping it would pull the process out of rotation over something that is not an outage.

Completions always report usage. Streams report it only when asked, so **TinyRouter asks on every stream**: each one goes upstream with `stream_options.include_usage: true`, whatever the client sent. When the client did not ask, the usage-only frame before `[DONE]` and the `"usage": null` OpenAI adds to every other chunk are taken back out, so it receives what it would have without the flag; frames that do not mention usage, comments and keepalives included, pass through byte for byte. Usage a provider sends beside content without being asked is left alone. TinyRouter reports what it observes rather than estimating: counts that are not whole non-negative numbers are discarded, and a client that disconnects mid-stream still has whatever the provider already reported counted against it.

A body that ends with no usage — the provider cut it short, or the client left before the usage frame — is never priced at zero. It is counted in `tinyrouter_usage_missing_total{provider,model}` and logged as a `usage_missing` warning with the request id and caller, so what went uncharged can be seen and reconciled. The Anthropic and Gemini adapters report no usage for a stream cut off before its final counts, rather than the partial ones they had. An `openai-compatible` server that rejects `stream_options` can be given `stream_usage: forward`, which sends only what the client sent; its streams then land in `usage_missing` unless the client asked or the server reports usage unasked.

TinyRouter logs a warning at startup when `server.api_key` is unset and the host is not loopback — that combination leaves `/v1` endpoints open to anyone who can reach the address. On SIGINT or SIGTERM it drains in-flight requests, including active streams, for up to ten seconds before closing the remaining connections.

TinyRouter does not terminate TLS. Put it behind a trusted reverse proxy when it is reachable outside a private machine or network. Protect the metrics endpoint separately if operational metadata is sensitive in your environment.
