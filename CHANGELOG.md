# Changelog

Notable changes per release. Versions follow semantic versioning with the 0.x caveat that **minor bumps carry the breaking changes**; patches are fixes. Dates are UTC.

## 0.12.0 — 2026-11-28

### Added

- `POST /v1/responses`, OpenAI's Responses API, which Codex now requires (`wire_api = "responses"`). It is served by `openai` and `openai-compatible` targets, passed to the provider's own `/responses` with only `model` replaced, and returned unchanged, streamed or not. Routing, retries, fallbacks, filters, prices, budgets (reserving `max_output_tokens`) and charges all apply. Usage is read from `input_tokens` and `output_tokens`, in the body or the stream's `response.completed` event. `anthropic` and `gemini` targets are skipped for it, and a route with only those answers `400 unsupported_endpoint`. See the [Routing contract](docs/routing.md#responses-api), which includes a Codex provider entry.

### Changed

- Calls started together can no longer all pass a caller's budget ([#17](https://github.com/honzabit/tinyrouter/issues/17)). Each call of a caller with a budget reserves its worst case when it starts: its estimated prompt at the input price, plus its output limit at the output price, on the most expensive priced target of its route. The reserve is settled to the real cost when the call's body ends, or released if the call fails. A call whose worst case does not fit in what is left is refused with `402 budget_exhausted`, and the message says what it could cost and what is left. The output limit is the request's `max_completion_tokens` or `max_tokens`, else the new optional `max_output_tokens` in a model's price, else an Anthropic provider's `default_max_tokens`. A request with none of these reserves all the caller has left, so it runs alone, and the caller's other calls are refused until it ends. `GET /admin/callers`, `PUT` and `GET /v1/budget` now also return `reserved_microdollars`. `budget_left_microdollars` is unchanged and does not include it. Against a mock provider, 8 calls at once with $0.0005 left now admit 2 and leave +88 µ$; in the #17 trial on 0.11.0, all 8 were admitted and the budget ended at -$0.0012.

### Fixed

- A client that leaves an answer no longer gets it free ([#16](https://github.com/honzabit/tinyrouter/issues/16)). Once a provider has started answering, the client leaving no longer aborts the upstream request. TinyRouter reads the rest of the body for the usage at its end and charges it, whether the answer is a stream or a completion. Reading on stops after two minutes or 8 MiB, and `timeout_ms` still bounds each gap. A caller could otherwise stream an answer to just before its usage frame and disconnect.
- A stream that stops before its usage frame after passing generated text is charged an estimate, where it used to be charged nothing. That covers a stream the provider cut, and one whose read-on hit a bound. The estimate is the prompt and the generated text at four UTF-8 bytes a token, with 1,500 tokens per image or other non-text part. It is counted in the new `tinyrouter_usage_estimated_total{provider,model}`, and logged as `usage_estimated` with the estimated tokens and cost. Such a stream is still counted in `tinyrouter_usage_missing_total`.

## 0.11.0 — 2026-11-28

### Added

- A named key can belong to a trusted front, a proxy that authenticates its own users and forwards their calls with one key. Marked `names_callers: true` in `server.api_keys` (as `{ key, names_callers }` in place of the plain secret), it may name who each request is for in an `x-tinyrouter-caller` header. That caller is logged as `caller`, beside the key's name as `client`. A caller name is checked (1–128 letters, digits, `_`, `.` or `-`, and never a configured key's name) and refused with `400 invalid_caller` otherwise. Any other key sending the header is refused with `400 caller_not_allowed` rather than silently counted as itself.
- Prices and cost. A provider's `prices` map gives its models a price in dollars per million tokens for `input`, optional `cached_input`, and `output`. Each answer's cost, in integer micro-dollars, comes only from the usage the provider reported. It is returned as `x-tinyrouter-cost` on a non-streaming answer, added to `tinyrouter_cost_microdollars_total{provider,model}`, and charged to its caller: the one a trusted front named, or the matching key's name. A target with no price has no cost rather than a cost of zero.
- Usage observation reads cached prompt tokens from `prompt_tokens_details.cached_tokens`, or DeepSeek's `prompt_cache_hit_tokens`.
- Every stream goes upstream with `stream_options.include_usage: true`, so streams can be counted and priced whether or not the client asked. For a client that did not ask, the usage-only frame and OpenAI's `"usage": null` fields are taken back out, so it receives what it would have without the flag. A body that ends with no usage, cut by the provider or left by the client, is counted in `tinyrouter_usage_missing_total{provider,model}` and logged as `usage_missing`, never priced at zero. An `openai-compatible` server that rejects `stream_options` can be given `stream_usage: forward`.
- An admin API for spend and budgets, served only when the new `server.admin_key` is set, and only to that key. It should stay on loopback, and TinyRouter warns at startup when it is not. `GET /admin/callers` returns each caller's spend with the process's `boot_id` and `since`, so a reader polling it can tell a restart from no spend. `PUT /admin/callers/{name}` sets a caller's budget left, and `DELETE` forgets the caller. Once its budget left is `0` or less, a caller is refused with `402 budget_exhausted` (type `insufficient_quota`) before anything goes upstream; a call already running finishes and is still charged. A caller with a budget is routed only to priced targets. `server.require_budget: true` refuses named callers with no budget set. Spend and budgets are held in memory only.
- `GET /v1/budget` returns the calling caller's own `budget_left_microdollars` (`null` with none set), `spent_microdollars`, and `since`. A key that names no caller gets `404 no_caller`.

### Changed

- A non-streaming answer is read in full before it is sent, so its cost can go in a header. A body that stalls is now answered with `504 provider_timeout_error`, and one that breaks off with `502 provider_error`, where the client used to get a truncated `200`. Neither is retried or fallen back from, since the provider has already been paid for that answer.
- The Anthropic adapter's `prompt_tokens` is now the whole prompt, `input_tokens` plus cache reads and cache writes, with cache reads in `prompt_tokens_details.cached_tokens`. It used to be `input_tokens` alone, which leaves out everything before the last cache breakpoint. Streams take the cumulative counts in `message_delta` when Anthropic sends them.
- The Anthropic and Gemini adapters no longer emit a usage frame for a stream cut off before its final counts. They used to emit the partial counts, or zeros, which read as the whole.
- The Gemini adapter's `completion_tokens` now includes `thoughtsTokenCount`, which Gemini bills as output, and its `prompt_tokens_details.cached_tokens` carries `cachedContentTokenCount`.

## 0.10.0 — 2026-10-22

### Breaking

- Native adapters no longer silently drop a tool choice they cannot translate. Anthropic and Gemini translate `auto`, `required`, `none`, and one named function. Anything else with tools enabled, such as OpenAI's `allowed_tools` (which can require a call or narrow which tools may be called), a `custom` choice, or a malformed one, now skips the target instead of quietly becoming `auto` with every tool callable. Routing continues to a target that can honor it, or returns `400 unsupported_parameter` with `error.param: "tool_choice"`. This routing-contract change belongs in a minor release.

### Changed

- The x64 executables (`linux-x64`, `linux-x64-musl`, `darwin-x64`) and the amd64 container image are built on Bun's baseline runtime, which does not need AVX2. Earlier builds stopped with "Illegal instruction" on CPUs and virtual machines without it. Archive names are unchanged.

## 0.9.1 — 2026-10-22

### Added

- An install script at `https://tinyrouter.dev/install.sh`. It picks the archive for the system, checks it against the release's `SHA256SUMS`, and unpacks it into the current directory without root. It installs the latest release, or the one passed as `| sh -s -- 0.9.0`. On systems without glibc it installs the musl build, and for releases that have none it stops with a message pointing to the container image. The site serves it from `main`, so it changes without a release; CI installs a real release with it on every push.
- Executables for musl distributions such as Alpine, where the glibc-linked ones cannot start: `tinyrouter-linux-x64-musl.tar.gz` and `tinyrouter-linux-arm64-musl.tar.gz`, listed in `SHA256SUMS` like the others. They need the C++ runtime, `apk add libstdc++` on Alpine. The release starts the x64 one on Alpine before publishing.

## 0.9.0 — 2026-10-22

### Breaking

- Native adapters no longer silently drop `n`, `logprobs`, or `top_logprobs`. Anthropic and Gemini targets are skipped for `n` other than 1, `logprobs: true`, and any `top_logprobs`, because neither translation can return extra choices or token log probabilities. Routes that previously succeeded by returning one choice without log probabilities now select a later compatible target or return `400 unsupported_parameter`.
- `reasoning_effort` now reaches native providers instead of being dropped. Anthropic receives `thinking: {type: "adaptive"}` with `output_config.effort` for `low`, `medium`, `high`, `xhigh`, and `max`. Gemini receives `generationConfig.thinkingConfig.thinkingLevel` for `minimal`, `low`, `medium`, and `high`. A value with no level of the same name (`none` and `minimal` on Anthropic; `none`, `xhigh`, and `max` on Gemini), or an unknown value, skips the target. Models without these controls (Claude 4.5 and older, Gemini 2.5) previously ignored the field; they now reject such requests with an upstream `400`, which ends routing. Anthropic counts thinking toward `max_tokens`, so requests that rely on `default_max_tokens: 4096` may need a larger limit at `high` effort and above.

### Added

- Two `anthropic` provider options for models that reject what the adapter forwards. Without them, each rejection is an upstream `400`, which ends routing even when a later target could serve the request.
  - `sampling_parameters: drop` leaves out `temperature` and `top_p`. Claude Opus 4.7 and later and the Claude 5 generation reject non-default values. On API version `2026-10-21`, every model rejects any value. Like `seed`, these are best-effort hints, so the target is still used.
  - Whatever `sampling_parameters` says, `temperature` and `top_p` are left out whenever the adapter turns adaptive thinking on for `reasoning_effort`. Every Claude model that accepts adaptive thinking rejects a custom `temperature` alongside it. So `temperature: 0.7` with `reasoning_effort` to `claude-sonnet-4-6` would otherwise be an upstream `400`; a request that worked before `reasoning_effort` was translated. The smoke check now sends that request to Anthropic.
  - `forced_tool_choice: skip` skips the provider's targets for `tool_choice: "required"` or a named function. Claude Opus 5.5, Sonnet 5.5, Fable 5.1, and Mythos 5.1 reject these. A forced choice is a protected requirement and is never weakened to `auto`. Routing continues to a target that can honor it, or fails with `400 unsupported_parameter` and `error.param: "tool_choice"`.

### Changed

- The smoke check's default Anthropic model is now `claude-sonnet-4-6`. It accepts adaptive thinking and forced tool use, and Anthropic and Gemini each get a live `reasoning_effort: "low"` completion. The `fast` example route keeps `claude-haiku-4-5`, with a comment saying it cannot take `reasoning_effort`. Local-fallback examples now use `claude-sonnet-4-6`.

### Fixed

- A provider that answers with an error status and then stops sending its body no longer holds the request open until the client gives up. `timeout_ms` now also bounds reading an error body. If it expires, the error is classified from the status alone, so a stalled `500` still retries or falls back according to `retry_statuses`.
- The `Authorization` scheme is matched case-insensitively, as RFC 9110 requires, so `bearer <key>` is accepted. A valid key sent with a lowercase scheme was previously refused with `401`. This covers `protect_observability` too.

### Unchanged

- `seed` is still dropped by both native adapters. It is a best-effort hint, not a protected requirement. TinyRouter does not translate `n` to Gemini's `candidateCount`, because Gemini 3 and later reject values above 1. Thinking output is neither surfaced in responses nor sent back on later turns. OpenAI and generic OpenAI-compatible requests remain passthrough. Skips follow the 0.8.0 rules: they are not retried, not counted as provider attempts, and do not affect circuit breakers. They are logged by parameter name without values.
- The new `sampling_parameters` and `forced_tool_choice` options default to `forward`, the existing behavior, because models that honor these parameters still need them. TinyRouter still keeps no model catalog: the operator states which providers serve such models, and an account serving both kinds can be configured as two providers with the same key.

## 0.8.0 — 2026-10-21

### Breaking

- Native adapters no longer silently discard protected output requirements. Anthropic is skipped for JSON response formats and strict tool schemas. Gemini is skipped for explicit strict JSON schemas, strict tool schemas, and `parallel_tool_calls: false` when tools are enabled. Routes that previously succeeded only by dropping these constraints now select a later compatible target or return `400 unsupported_parameter`. This routing-contract change belongs in a minor release.

### Added

- Capability errors identify the unsupported field in `error.param`. Attempt logs include `errorCode` and `parameter` alongside the existing `unsupported` outcome, without recording parameter values or request bodies.
- Regression coverage for constrained fallback, preserved outgoing payloads, unsupported-target skips, upstream error precedence, circuit/metric isolation, direct targets, cancellation, and no replay after a selected stream fails.

### Unchanged

- OpenAI and generic OpenAI-compatible requests remain passthrough. Gemini's existing non-strict JSON translation and Anthropic's serial-tool translation are retained. Capability skips do not trigger retries or count as provider failures; real upstream errors retain the existing retry policy. No provider capability catalog, new dependency, configuration option, or response validator is introduced.

## 0.7.0 — 2026-08-05

### Changed

- A target that cannot represent the request's content is now **skipped rather than failing the request**. Previously a route such as `[gemini/…, openai/…]` given an `https` image URL died at translation with `400 unsupported_content` and never contacted a provider, even though a later target would have accepted it. This is the rule filters already followed — a target that may not receive the content says nothing about the targets after it — now applied to content translation as well. The request still fails with `unsupported_content` when no target can represent it, and a real failure from a target that was actually tried is still reported ahead of it.
- Attempt logs gained an `unsupported` outcome, distinct from `blocked`, so a capability skip is not mistaken for a filter rejection.

## 0.6.1 — 2026-08-05

### Added

- `tinyrouter.example.yaml` ships inside each release archive and as a standalone asset. The executable cannot start without a configuration, and the schema gains keys between versions, so the example now travels with the binary that understands it. Named `.example.` so extracting cannot overwrite a real configuration.

## 0.6.0 — 2026-08-05

### Added

- `server.api_keys` names several callers, so one can be revoked by deleting a line rather than rotating a secret everyone shares. The matching key's name appears in the request log as `client`. Additive: `server.api_key` is unchanged.

### Changed

- Keys are compared as SHA-256 digests, so the time a rejection takes discloses neither the length of the presented key nor how many configured keys resemble it.
- A refused request is now logged at warn with its request id and counted as a `401`. It previously produced no log line and no metric at all.
- Loading rejects two names sharing one secret, which would have made revoking either revoke neither.
- Documentation moved to [`docs/`](docs/) and [tinyrouter.dev](https://tinyrouter.dev); the README is the pitch, install, and quickstart.

## 0.5.0 — 2026-08-05

### Breaking

- **`server.host` now defaults to `127.0.0.1`** instead of `0.0.0.0`. A gateway that omits `host` is no longer reachable from other machines. Set it explicitly to serve them. The container image sets `TINYROUTER_HOST=0.0.0.0` for itself, and the environment fills a blank host, so containers are unaffected.

### Added

- `tinyrouter_circuit_open{provider}` and `circuit_breaker` state on `/readyz`, so a demoted provider is visible rather than silently reordering routing.
- `server.allow_origin` shares the observability endpoints with named browser origins. Exact origins only; `/v1/chat/completions` is never shared.
- `server.protect_observability` puts `/readyz` and `/metrics` behind the gateway key. `/healthz` is never gated.
- A single-file status page in [`ui/`](ui/README.md), also attached to each release as `tinyrouter-ui.html`.

### Changed

- Loading rejects an `idle_timeout_seconds` that would preempt `body_timeout_ms`, which silently disabled the `408` response.

## 0.4.0 — 2026-08-05

### Added

- `tinyrouter_tokens_total{provider,model,kind}` reports the tokens providers state, so spend can be attributed per model without a database. Streaming requests only carry usage when the client sets `stream_options.include_usage`.
- `tinyrouter_response_bodies_total{provider,model,outcome}` records how each body ended — a provider that answers `200` and then hangs is invisible in every status counter.
- Opt-in circuit breaking via `routing.circuit_breaker`. A provider that keeps failing is demoted to a last resort rather than costing every request its full timeout. Off by default.
- `server.body_timeout_ms` bounds the gap between request-body chunks.

### Changed

- A client that disconnects ends the request with `499 client_closed_request` and is never counted against a provider, whether it leaves while its body is arriving, while a provider answers, or during a retry wait.
- Provider health is judged by the response delivered rather than by prompt headers.

## 0.3.1 — 2026-08-05

### Changed

- A provider that returns headers and then stalls is cut loose instead of holding the connection open. `timeout_ms` now bounds each gap between body chunks, not just the wait for headers.

## 0.3.0 — 2026-08-05

### Added

- Deterministic request filters. `block` refuses a request naming the rule, `redact` replaces matches with a marker. Scopeable per provider, so local targets can stay unfiltered while cloud ones do not.

## 0.2.0 — 2026-08-04

### Added

- Retries of the same target wait: the provider's `Retry-After` when sent, otherwise a jittered exponential delay bounded by `backoff_max_ms`. Falling back to a different target stays immediate.

## 0.1.2 — 2026-08-04

### Added

- Multi-architecture container images published to GHCR.

### Fixed

- Release executables ship as compressed archives, so macOS does not report a download as damaged.
- Provider rate limits during smoke checks are reported as skipped rather than failed.

## 0.1.1 — 2026-08-04

### Changed

- Releases are gated on live smoke checks, and `package.json` is the single source of the version.

## 0.1.0 — 2026-08-04

First release. OpenAI-compatible gateway with deterministic ordered fallback across OpenAI, Anthropic, Gemini, and generic OpenAI-compatible providers.
