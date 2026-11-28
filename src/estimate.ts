import type { ChatCompletionRequest } from "./types.ts";

// Token counts guessed from text, for the one case where a provider never
// reports them: a stream that ended before its usage frame. A tokenizer per
// model would be a dependency per provider; four UTF-8 bytes a token is the
// usual figure for English and code, and it errs high for scripts whose
// characters take three bytes and about a token each.
const BYTES_PER_TOKEN = 4;
// What a non-text part (an image, audio, a file) is guessed to cost. Its
// bytes say little - a base64 image is far more bytes than tokens - so it is
// a flat figure near the most an image costs at the major providers.
const NON_TEXT_PART_TOKENS = 1_500;
// The role and separators each message adds around its content.
const MESSAGE_OVERHEAD_TOKENS = 4;

const encoder = new TextEncoder();

export function bytesToTokens(bytes: number): number {
  return Math.ceil(bytes / BYTES_PER_TOKEN);
}

function textTokens(text: string): number {
  return bytesToTokens(encoder.encode(text).byteLength);
}

function contentTokens(content: unknown): number {
  if (content === undefined || content === null) return 0;
  if (typeof content === "string") return textTokens(content);
  if (!Array.isArray(content)) return textTokens(JSON.stringify(content));
  let tokens = 0;
  for (const part of content) {
    if (part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      tokens += typeof text === "string" ? textTokens(text) : 0;
    } else {
      tokens += NON_TEXT_PART_TOKENS;
    }
  }
  return tokens;
}

// The prompt as the provider would count it, roughly: every message's text,
// the tool calls it carries, and the tool definitions sent with it.
export function estimatePromptTokens(input: ChatCompletionRequest): number {
  let tokens = 0;
  for (const message of input.messages) {
    tokens += MESSAGE_OVERHEAD_TOKENS + contentTokens(message.content);
    if (message.tool_calls !== undefined) tokens += textTokens(JSON.stringify(message.tool_calls));
  }
  if (input.tools !== undefined) tokens += textTokens(JSON.stringify(input.tools));
  return tokens;
}
