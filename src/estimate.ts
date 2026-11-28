import type { ChatCompletionRequest, ResponsesRequest } from "./types.ts";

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

// Parts of a Responses input item that are not text, guessed at the flat
// figure rather than counted by their bytes.
const NON_TEXT_TYPES = new Set(["input_image", "input_file", "input_audio", "image_url", "image"]);

function itemTokens(item: unknown): number {
  if (typeof item === "string") return textTokens(item);
  if (item === null || typeof item !== "object") return 0;
  if (Array.isArray(item)) return item.reduce((sum: number, part) => sum + itemTokens(part), 0);
  const record = item as Record<string, unknown>;
  if (typeof record.type === "string" && NON_TEXT_TYPES.has(record.type)) return NON_TEXT_PART_TOKENS;
  let tokens = 0;
  for (const [key, value] of Object.entries(record)) {
    // Encrypted reasoning carried between turns is sent back as input, and
    // is billed as the reasoning it stands for, not as its ciphertext; its
    // length is the best guess there is.
    if (key === "type" || key === "id" || key === "call_id" || key === "role" || key === "status") continue;
    tokens += itemTokens(value);
  }
  return tokens;
}

// A Responses request's prompt: its instructions, its input text or items,
// and its tools.
export function estimateResponsesPromptTokens(input: ResponsesRequest): number {
  let tokens = typeof input.instructions === "string" ? textTokens(input.instructions) : 0;
  if (typeof input.input === "string") tokens += MESSAGE_OVERHEAD_TOKENS + textTokens(input.input);
  else for (const item of input.input) tokens += MESSAGE_OVERHEAD_TOKENS + itemTokens(item);
  if (input.tools !== undefined) tokens += textTokens(JSON.stringify(input.tools));
  return tokens;
}
