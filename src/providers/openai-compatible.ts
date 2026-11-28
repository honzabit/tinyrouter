import type { ProviderConfig } from "../config.ts";
import type { ChatCompletionRequest, ResponsesRequest } from "../types.ts";
import type { ProviderAdapter } from "./provider.ts";
import { joinUrl, parseProviderError, responseHeaders } from "./provider.ts";

function passthrough(response: Response, stream: boolean): Response {
  const contentType = stream ? "text/event-stream; charset=utf-8" : "application/json";
  return new Response(response.body, {
    status: response.status,
    headers: responseHeaders(contentType, response.headers),
  });
}

type OpenAIProviderConfig = Extract<ProviderConfig, { type: "openai" | "openai-compatible" }>;

export class OpenAICompatibleAdapter implements ProviderAdapter {
  readonly type: OpenAIProviderConfig["type"];
  readonly timeoutMs: number;

  constructor(
    readonly id: string,
    private readonly config: OpenAIProviderConfig,
  ) {
    this.type = config.type;
    this.timeoutMs = config.timeout_ms;
  }

  #post(path: string, body: object, signal: AbortSignal): Request {
    const headers = new Headers(this.config.headers);
    headers.set("content-type", "application/json");
    if (this.config.api_key !== undefined) headers.set("authorization", `Bearer ${this.config.api_key}`);
    return new Request(joinUrl(this.config.base_url, path), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal,
    });
  }

  createRequest(input: ChatCompletionRequest, model: string, signal: AbortSignal): Request {
    return this.#post("chat/completions", { ...input, model }, signal);
  }

  async normalizeResponse(
    response: Response,
    input: ChatCompletionRequest,
    _model: string,
  ): Promise<Response> {
    return passthrough(response, input.stream === true);
  }

  // Sent as the client sent it, with only the model replaced. A server that
  // does not implement /responses answers 404, which ends routing like any
  // other refusal.
  readonly responses = {
    createRequest: (input: ResponsesRequest, model: string, signal: AbortSignal): Request =>
      this.#post("responses", { ...input, model }, signal),
    normalizeResponse: (response: Response, input: ResponsesRequest): Response =>
      passthrough(response, input.stream === true),
  };

  parseError(response: Response) {
    return parseProviderError(response, this.id);
  }
}
