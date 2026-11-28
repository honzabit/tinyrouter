import { z } from "zod";
import { GatewayError } from "./errors.ts";
import type {
  ChatCompletionRequest,
  ChatMessage,
  JsonObject,
  ResponsesRequest,
  RouteRequest,
} from "./types.ts";

// Deliberately small and high-precision: deterministic shapes only. Every
// quantifier is bounded, and each pattern starts with either a literal prefix
// or a negative lookbehind that admits one match start per run of candidate
// characters - without that, a long non-matching run makes every position a
// viable start and scanning becomes quadratic. This is pattern redaction, not
// PII detection: no regex finds names or addresses, and the README says so.
const BUILTIN_PATTERNS = {
  email: /(?<![\p{L}\p{N}._%+'-])[\p{L}\p{N}._%+'-]{1,64}@[\p{L}\p{N}.-]{1,251}\.\p{L}{2,24}/u,
  e164_phone: /(?<!\d)\+[1-9]\d{7,14}(?!\d)/u,
  // 13-19 digits, optionally grouped by spaces, non-breaking spaces, or
  // hyphens, which covers Visa/Mastercard 4-4-4-4, Amex 4-6-5, and 13-digit
  // legacy numbers. Shape only - no Luhn check.
  credit_card: /(?<!\d)(?:\d[  -]?){12,18}\d(?!\d)/u,
  anthropic_api_key: /\bsk-ant-[A-Za-z0-9_-]{10,255}/u,
  openai_api_key: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,255}/u,
  aws_access_key: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u,
  github_token: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/u,
  // The whole PEM block, so redaction removes the key material and not just
  // its header; an unterminated block is redacted through the end of the text.
  private_key: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/u,
};

type BuiltinPattern = keyof typeof BUILTIN_PATTERNS;
const builtinNames = Object.keys(BUILTIN_PATTERNS) as [BuiltinPattern, ...BuiltinPattern[]];
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function compilable(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

// A pattern that matches the empty string would insert a marker at every
// position and destroy the message, so it is rejected rather than applied.
function matchesEmpty(pattern: string): boolean {
  return new RegExp(pattern).test("");
}

const commonFilterFields = {
  patterns: z.array(z.enum(builtinNames)).default([]),
  pattern: z
    .string()
    .refine(compilable, "must be a valid regular expression")
    .refine((p) => !compilable(p) || !matchesEmpty(p), "must not match the empty string")
    .optional(),
  name: z.string().regex(identifier).optional(),
  // Which providers the filter applies to; omitted means every provider.
  // Referenced ids are checked against the configuration in config.ts.
  providers: z.array(z.string().regex(identifier)).min(1).optional(),
};

export const filterSchema = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("block"), ...commonFilterFields }),
    z.strictObject({ type: z.literal("redact"), ...commonFilterFields, replacement: z.string().optional() }),
  ])
  .refine(
    (filter) => filter.patterns.length > 0 || filter.pattern !== undefined,
    "needs at least one pattern",
  )
  .refine(
    (filter) => filter.pattern === undefined || filter.name !== undefined,
    "custom patterns need a name",
  );

export type FilterConfig = z.infer<typeof filterSchema>;

export function filtersForProvider(filters: FilterConfig[], providerId: string): FilterConfig[] {
  return filters.filter((filter) => filter.providers === undefined || filter.providers.includes(providerId));
}

interface Rule {
  name: string;
  regex: RegExp;
}

// Redact rules carry the g flag for replace; block rules must not, because
// test() on a g regex resumes from lastIndex and would skip matches on the
// next request.
function compileRules(filter: FilterConfig): Rule[] {
  const suffix = filter.type === "redact" ? "g" : "";
  const rules: Rule[] = filter.patterns.map((name) => ({
    name,
    regex: new RegExp(BUILTIN_PATTERNS[name].source, BUILTIN_PATTERNS[name].flags + suffix),
  }));
  if (filter.pattern !== undefined) {
    const name = filter.name ?? "custom";
    if (matchesEmpty(filter.pattern)) {
      throw new Error(`Filter pattern '${name}' matches the empty string.`);
    }
    rules.push({ name, regex: new RegExp(filter.pattern, suffix) });
  }
  return rules;
}

// Tool-call arguments must stay parseable: splicing a marker into the raw text
// can break the JSON, and the Anthropic adapter answers unparseable arguments
// by sending an empty tool input, silently dropping every field. So redact
// within parsed values instead, and fall back to raw text when the arguments
// are not JSON to begin with.
function mapJsonText(text: string, map: (text: string) => string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return map(text);
  }
  let changed = false;
  const mapValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      const mapped = map(value);
      if (mapped !== value) changed = true;
      return mapped;
    }
    // A redacted number cannot stay a number; a string keeps the JSON valid
    // and the surrounding fields intact.
    if (typeof value === "number" || typeof value === "boolean") {
      const source = String(value);
      const mapped = map(source);
      if (mapped === source) return value;
      changed = true;
      return mapped;
    }
    if (Array.isArray(value)) return value.map(mapValue);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapValue(item)]));
    }
    return value;
  };
  const result = mapValue(parsed);
  // Re-serializing normalizes whitespace, so only do it when a rule fired.
  return changed ? JSON.stringify(result) : text;
}

// Filters see content-bearing text only: string content, the text of text
// parts, and tool-call arguments (both the current `tool_calls` shape and the
// legacy `function_call` one). Structural fields - roles, names, ids, image
// URLs - are never scanned, and fields outside `messages` are never touched.
// Returns the original message when no text changed, so an unmatched request
// is forwarded without being rebuilt.
function mapMessage(message: ChatMessage, map: (text: string) => string): ChatMessage {
  const next: ChatMessage = { ...message };
  let changed = false;

  if (typeof next.content === "string") {
    const mapped = map(next.content);
    if (mapped !== next.content) {
      next.content = mapped;
      changed = true;
    }
  } else if (Array.isArray(next.content)) {
    let partChanged = false;
    const parts = next.content.map((part) => {
      if (part === null || typeof part !== "object") return part;
      const record = part as JsonObject;
      if (record.type !== "text" || typeof record.text !== "string") return part;
      const mapped = map(record.text);
      if (mapped === record.text) return part;
      partChanged = true;
      return { ...record, text: mapped };
    });
    if (partChanged) {
      next.content = parts;
      changed = true;
    }
  }

  if (next.tool_calls !== undefined) {
    let callChanged = false;
    const calls = next.tool_calls.map((call) => {
      const mapped = mapJsonText(call.function.arguments, map);
      if (mapped === call.function.arguments) return call;
      callChanged = true;
      return { ...call, function: { ...call.function, arguments: mapped } };
    });
    if (callChanged) {
      next.tool_calls = calls;
      changed = true;
    }
  }

  const legacy = next.function_call;
  if (legacy !== null && typeof legacy === "object") {
    const call = legacy as JsonObject;
    if (typeof call.arguments === "string") {
      const mapped = mapJsonText(call.arguments, map);
      if (mapped !== call.arguments) {
        next.function_call = { ...call, arguments: mapped };
        changed = true;
      }
    }
  }

  return changed ? next : message;
}

// The text of a Responses API input: the instructions, a string input, and
// in input items, message text parts, function-call arguments and their
// outputs. Images, files and anything else pass as they came, as image parts
// do for chat.
function mapResponseItem(item: unknown, map: (text: string) => string): unknown {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
  const record = item as JsonObject;
  let next: JsonObject | undefined;
  const set = (key: string, value: unknown) => {
    next ??= { ...record };
    next[key] = value;
  };
  if (typeof record.content === "string") {
    const mapped = map(record.content);
    if (mapped !== record.content) set("content", mapped);
  } else if (Array.isArray(record.content)) {
    let partChanged = false;
    const parts = record.content.map((part) => {
      if (part === null || typeof part !== "object") return part;
      const text = (part as JsonObject).text;
      if (typeof text !== "string") return part;
      const mapped = map(text);
      if (mapped === text) return part;
      partChanged = true;
      return { ...(part as JsonObject), text: mapped };
    });
    if (partChanged) set("content", parts);
  }
  if (typeof record.arguments === "string") {
    const mapped = mapJsonText(record.arguments, map);
    if (mapped !== record.arguments) set("arguments", mapped);
  }
  if (typeof record.output === "string") {
    const mapped = map(record.output);
    if (mapped !== record.output) set("output", mapped);
  }
  return next ?? item;
}

function mapResponses(input: ResponsesRequest, map: (text: string) => string): ResponsesRequest {
  let next: ResponsesRequest | undefined;
  if (typeof input.instructions === "string") {
    const mapped = map(input.instructions);
    if (mapped !== input.instructions) next = { ...input, instructions: mapped };
  }
  if (typeof input.input === "string") {
    const mapped = map(input.input);
    if (mapped !== input.input) next = { ...(next ?? input), input: mapped };
  } else {
    let changed = false;
    const items = input.input.map((item) => {
      const mapped = mapResponseItem(item, map);
      if (mapped !== item) changed = true;
      return mapped;
    });
    if (changed) next = { ...(next ?? input), input: items };
  }
  return next ?? input;
}

type Step = { rule: Rule; marker: string | undefined };

// Folds every rule over a piece of text, counting redactions into `count`.
function applySteps(steps: Step[], count: { redactions: number }): (text: string) => string {
  return (text) => {
    let result = text;
    for (const { rule, marker } of steps) {
      if (marker === undefined) {
        if (rule.regex.test(result)) {
          throw new GatewayError({
            message: `Request blocked by content filter '${rule.name}'.`,
            status: 400,
            type: "invalid_request_error",
            code: "blocked_by_filter",
          });
        }
        continue;
      }
      result = result.replace(rule.regex, () => {
        count.redactions += 1;
        return marker;
      });
    }
    return result;
  };
}

function compileSteps(filters: FilterConfig[]): Step[] {
  return filters.flatMap((filter) =>
    compileRules(filter).map((rule) => ({
      rule,
      marker: filter.type === "block" ? undefined : (filter.replacement ?? `[redacted:${rule.name}]`),
    })),
  );
}

function filterChat(steps: Step[], input: ChatCompletionRequest) {
  const count = { redactions: 0 };
  const apply = applySteps(steps, count);
  let changed = false;
  const messages = input.messages.map((message) => {
    const next = mapMessage(message, apply);
    if (next === message) return message;
    changed = true;
    return next;
  });
  return { input: changed ? { ...input, messages } : input, redactions: count.redactions };
}

// Filters run in configured order, once per request per provider, in a single
// pass over each message: every rule is folded over each piece of text, and a
// message is rebuilt only if some rule actually changed it. Blocks name the
// rule but never echo what matched.
export function createFilterChain(
  filters: FilterConfig[],
): (input: ChatCompletionRequest) => { input: ChatCompletionRequest; redactions: number } {
  if (filters.length === 0) return (input) => ({ input, redactions: 0 });
  const steps = compileSteps(filters);
  return (input) => filterChat(steps, input);
}

// The same rules for either endpoint, so a provider's filters hold whichever
// API the request came in on.
export function createRouteFilterChain(
  filters: FilterConfig[],
): (request: RouteRequest) => { request: RouteRequest; redactions: number } {
  if (filters.length === 0) return (request) => ({ request, redactions: 0 });
  const steps = compileSteps(filters);
  return (request) => {
    if (request.endpoint === "chat") {
      const filtered = filterChat(steps, request.body);
      return { request: { endpoint: "chat", body: filtered.input }, redactions: filtered.redactions };
    }
    const count = { redactions: 0 };
    const body = mapResponses(request.body, applySteps(steps, count));
    return { request: { endpoint: "responses", body }, redactions: count.redactions };
  };
}
