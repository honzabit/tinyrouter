import type { ChatCompletionRequest } from "./types.ts";

export interface TokenUsage {
  prompt: number;
  // The part of `prompt` read from the provider's prompt cache, which most
  // providers charge less for. Zero when the provider reports none.
  cached: number;
  completion: number;
}

// Only the tail of a body is retained. Providers report usage last - at the end
// of a completion object, and in the final frame of a stream - so this bounds
// memory to a constant per request regardless of how much was generated, and
// works the same for a stream and a completion.
const TAIL_CHARS = 65_536;

// Counts arrive from a provider, which is not trusted input: a value that is
// not a whole non-negative number would otherwise be folded into a counter it
// poisons for the life of the process.
function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : -1;
}

// OpenAI reports cached prompt tokens in prompt_tokens_details; DeepSeek's
// OpenAI-compatible API reports them as prompt_cache_hit_tokens instead. Both
// are a part of prompt_tokens. An absent or unreadable count is no cache hit,
// which prices the prompt at the full input rate: the larger figure, never a
// discount the provider did not report. More than the prompt is nonsense and
// is held to the prompt, for the same reason.
function cachedCount(record: { prompt_tokens_details?: unknown; prompt_cache_hit_tokens?: unknown }): number {
  const details = record.prompt_tokens_details;
  const fromDetails =
    details !== null && typeof details === "object"
      ? tokenCount((details as { cached_tokens?: unknown }).cached_tokens)
      : -1;
  if (fromDetails >= 0) return fromDetails;
  return Math.max(0, tokenCount(record.prompt_cache_hit_tokens));
}

function toUsage(value: unknown): TokenUsage | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: unknown;
    prompt_cache_hit_tokens?: unknown;
    input_tokens?: unknown;
    output_tokens?: unknown;
    input_tokens_details?: unknown;
  };
  // The Responses API names the same counts input and output, with its
  // cached tokens in input_tokens_details.
  const responses = record.prompt_tokens === undefined && record.input_tokens !== undefined;
  const prompt = tokenCount(responses ? record.input_tokens : record.prompt_tokens);
  const completion = tokenCount(responses ? record.output_tokens : record.completion_tokens);
  if (prompt < 0 || completion < 0) return undefined;
  if (prompt === 0 && completion === 0) return undefined;
  const cached = cachedCount(responses ? { prompt_tokens_details: record.input_tokens_details } : record);
  return { prompt, cached: Math.min(cached, prompt), completion };
}

// Returns the index just past the object opening at `start`, or -1 when the
// text does not contain a complete one. String contents are skipped so a brace
// inside a value cannot end the object early.
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return -1;
}

// Finds the last usable `"usage": { ... }` object in the text. Working from a
// key rather than parsing the whole body means a stream frame, a completion,
// and a fragment left over from an earlier chunk are all handled the same way.
function extractUsage(text: string): TokenUsage | undefined {
  let key = text.lastIndexOf('"usage"');
  while (key >= 0) {
    const open = text.indexOf("{", key);
    if (open >= 0) {
      const end = objectEnd(text, open);
      if (end > 0) {
        try {
          const usage = toUsage(JSON.parse(text.slice(open, end)));
          if (usage !== undefined) return usage;
        } catch {
          // Not a complete object; fall through to an earlier occurrence.
        }
      }
    }
    key = key === 0 ? -1 : text.lastIndexOf('"usage"', key - 1);
  }
  return undefined;
}

// How a body stopped. A provider is answerable for `completed` and `failed`;
// `cancelled` is the client's doing and is evidence of neither.
export type StreamEnd = "completed" | "cancelled" | "failed";

// What a body carried besides its usage, for when it carried none.
export interface BodySeen {
  // UTF-8 bytes of generated text in an SSE body's deltas: content,
  // reasoning, refusals, and tool-call names and arguments. Zero for a body
  // that is not a stream.
  completionBytes: number;
}

// How long, and how far, a body is read on after its client cancels, for the
// usage frame at its end. The provider generates and bills the answer whether
// or not anyone is still reading, so reading on is how it gets charged. The
// bounds keep a long answer from holding the upstream connection for nothing:
// past them the body is let go and charged as it ended, which may be with no
// usage at all.
export interface DrainBounds {
  ms: number;
  bytes: number;
}

export const DEFAULT_DRAIN: DrainBounds = { ms: 120_000, bytes: 8 * 1024 * 1024 };

function addBytes(text: unknown, utf8: TextEncoder): number {
  return typeof text === "string" ? utf8.encode(text).byteLength : 0;
}

// The generated text in one SSE frame's data, as bytes: a chat chunk's
// deltas, or a Responses API text, reasoning or arguments delta event. A
// frame that does not parse, or is neither, adds nothing.
function deltaBytes(frame: string, utf8: TextEncoder): number {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (data === "" || data === "[DONE]" || !(data.includes('"choices"') || data.includes('"delta"'))) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return 0;
  }
  const event = parsed as { type?: unknown; delta?: unknown } | null;
  if (typeof event?.type === "string" && event.type.endsWith(".delta")) {
    // Audio deltas are base64, whose bytes are not tokens of text.
    return event.type.includes("audio") ? 0 : addBytes(event.delta, utf8);
  }
  const choices = (parsed as { choices?: unknown } | null)?.choices;
  if (!Array.isArray(choices)) return 0;
  let bytes = 0;
  for (const choice of choices) {
    const delta = (choice as { delta?: unknown } | null)?.delta;
    if (delta === null || typeof delta !== "object") continue;
    const fields = delta as Record<string, unknown>;
    bytes += addBytes(fields.content, utf8);
    bytes += addBytes(fields.reasoning_content, utf8);
    bytes += addBytes(fields.reasoning, utf8);
    bytes += addBytes(fields.refusal, utf8);
    if (Array.isArray(fields.tool_calls)) {
      for (const call of fields.tool_calls) {
        const fn = (call as { function?: { name?: unknown; arguments?: unknown } } | null)?.function;
        bytes += addBytes(fn?.name, utf8) + addBytes(fn?.arguments, utf8);
      }
    }
  }
  return bytes;
}

// Passes the body through untouched while watching it for the usage the
// provider reported, so accounting never changes what the client receives.
// Streaming requests only carry usage when the client asks for it, so a stream
// without it is reported as no usage rather than as zero. `onEnd` reports how
// the body ended, which is the first point at which a response is known to
// have been delivered rather than merely started.
export function observeUsage(
  response: Response,
  record: (usage: TokenUsage) => void,
  // Also given the usage, or undefined when the body carried none, so one
  // place can settle both how a body ended and what it cost.
  onEnd?: (end: StreamEnd, usage: TokenUsage | undefined, seen: BodySeen) => void,
  drainBounds: DrainBounds = DEFAULT_DRAIN,
): Response {
  if (response.body === null) {
    onEnd?.("completed", undefined, { completionBytes: 0 });
    return response;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const utf8 = new TextEncoder();
  const sse = (response.headers.get("content-type") ?? "").startsWith("text/event-stream");
  let tail = "";
  // An SSE frame not yet whole. Held only to count its text, so one that
  // grows past the tail window is dropped rather than held without bound.
  let pending = "";
  let completionBytes = 0;
  let ended = false;
  let cancelled = false;

  const take = (text: string) => {
    tail += text;
    if (tail.length > TAIL_CHARS) tail = tail.slice(-TAIL_CHARS);
    if (!sse) return;
    pending += text;
    const frames = pending.split(/\r?\n\r?\n/);
    pending = frames.pop() ?? "";
    for (const frame of frames) completionBytes += deltaBytes(frame, utf8);
    if (pending.length > TAIL_CHARS) pending = "";
  };

  const finish = (end: StreamEnd) => {
    if (ended) return;
    ended = true;
    if (sse && pending !== "") completionBytes += deltaBytes(pending, utf8);
    const usage = extractUsage(tail);
    if (usage !== undefined) record(usage);
    onEnd?.(end, usage, { completionBytes });
  };

  // Reads what is left of a body nobody is reading any more, up to the
  // bounds, so the usage at its end is still seen.
  const drain = async () => {
    let read = 0;
    const timer = setTimeout(() => {
      void reader.cancel(new Error("Stopped reading a cancelled body.")).catch(() => {});
    }, drainBounds.ms);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          take(decoder.decode());
          break;
        }
        read += value.byteLength;
        take(decoder.decode(value, { stream: true }));
        if (read > drainBounds.bytes) {
          void reader.cancel(new Error("Stopped reading a cancelled body.")).catch(() => {});
          break;
        }
      }
    } catch {
      // The provider broke off, or a bound cut the read short. Either way,
      // what was read is all there is to charge.
    } finally {
      clearTimeout(timer);
    }
    finish("cancelled");
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await reader.read();
      } catch (error) {
        // A read the client cancelled under is the drain's to settle.
        if (cancelled) return;
        // The provider cut its own stream short. The client has to see that,
        // but everything it sent before the break was still generated - and
        // charged for - so it still counts.
        finish("failed");
        controller.error(error);
        return;
      }
      const { done, value } = result;
      // The client cancelled while this read was waiting. Its chunk still
      // came before anything the drain reads, so it is counted, not sent.
      if (cancelled) {
        if (!done) take(decoder.decode(value, { stream: true }));
        return;
      }
      if (done) {
        take(decoder.decode());
        finish("completed");
        controller.close();
        return;
      }
      take(decoder.decode(value, { stream: true }));
      controller.enqueue(value);
    },
    cancel() {
      // The client went away, but the provider goes on generating - and
      // billing - the rest of the answer, and reports what it all came to
      // only at the end. Read on for that rather than letting it go.
      if (ended) return;
      cancelled = true;
      void drain();
    },
  });

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// Asks for usage on every stream, whether or not the client did, because a
// stream reports usage only when asked and an answer with no usage cannot be
// priced. What the client receives is put back the way it asked for it by
// withoutUsageFrames.
export function requestUsage(input: ChatCompletionRequest): ChatCompletionRequest {
  if (input.stream !== true) return input;
  return { ...input, stream_options: { ...(input.stream_options ?? {}), include_usage: true } };
}

export function clientAskedForUsage(input: ChatCompletionRequest): boolean {
  return input.stream_options?.include_usage === true;
}

const encoder = new TextEncoder();
const FRAME_END = /\r?\n\r?\n/g;

// Undoes what asking for usage adds to a stream, for a client that did not
// ask: the usage-only frame before [DONE] (empty choices, a usage object), and
// the `"usage": null` OpenAI then puts on every other chunk. Only frames that
// mention usage are parsed; everything else, comments and keepalives
// included, passes through byte for byte. A frame that does not parse is left
// as it came, since guessing at it would change more than was added.
function stripUsage(frame: string): string {
  if (!frame.includes('"usage"')) return frame;
  const lines = frame.split(/\r?\n/);
  const data = lines.filter((line) => line.startsWith("data:"));
  if (data.length === 0) return frame;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.map((line) => line.slice(5).replace(/^ /, "")).join("\n"));
  } catch {
    return frame;
  }
  if (parsed === null || typeof parsed !== "object" || !("usage" in parsed)) return frame;
  const chunk = parsed as { usage: unknown; choices?: unknown };
  if (chunk.usage !== null) {
    // Usage beside content is something some providers send unasked, so it
    // stays; only the frame that exists to carry usage goes.
    return Array.isArray(chunk.choices) && chunk.choices.length === 0 ? "" : frame;
  }
  const { usage: _, ...rest } = chunk;
  const other = lines.filter((line) => line !== "" && !line.startsWith("data:"));
  return `${[...other, `data: ${JSON.stringify(rest)}`].join("\n")}\n\n`;
}

export function withoutUsageFrames(response: Response): Response {
  if (response.body === null) return response;
  const decoder = new TextDecoder();
  let buffer = "";
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // A frame is held until it is whole, since whether it goes depends
        // on all of it. Searching from just before the new text - far enough
        // back for a separator split across chunks - keeps a long frame
        // arriving in many chunks from being rescanned each time.
        FRAME_END.lastIndex = Math.max(0, buffer.length - 3);
        buffer += decoder.decode(chunk, { stream: true });
        let start = 0;
        for (let match = FRAME_END.exec(buffer); match !== null; match = FRAME_END.exec(buffer)) {
          const end = match.index + match[0].length;
          const kept = stripUsage(buffer.slice(start, end));
          if (kept !== "") controller.enqueue(encoder.encode(kept));
          start = end;
        }
        buffer = buffer.slice(start);
      },
      flush(controller) {
        buffer += decoder.decode();
        const kept = buffer === "" ? "" : stripUsage(buffer);
        if (kept !== "") controller.enqueue(encoder.encode(kept));
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
