import { z } from "zod";

export type JsonObject = Record<string, unknown>;

const toolCallSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("function"),
  function: z.looseObject({
    name: z.string().min(1),
    arguments: z.string(),
  }),
});

const toolSchema = z.looseObject({
  type: z.literal("function"),
  function: z.looseObject({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
  }),
});

const messageSchema = z.looseObject({
  role: z.enum(["system", "developer", "user", "assistant", "tool"]),
  content: z.unknown().optional(),
  name: z.string().optional(),
  tool_call_id: z.string().optional(),
  tool_calls: z.array(toolCallSchema).optional(),
});

const modelSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}]+$/u, "must not contain control characters");

export const chatRequestSchema = z.looseObject({
  model: modelSchema,
  messages: z.array(messageSchema).min(1),
  stream: z.boolean().optional(),
  stream_options: z.looseObject({ include_usage: z.boolean().nullish() }).nullish(),
  tools: z.array(toolSchema).optional(),
});

// OpenAI's Responses API, as Codex and other agents speak it. Only what
// TinyRouter reads is checked: the model it routes on, the input it filters
// and estimates, and whether to stream. Everything else is the provider's to
// accept or refuse, and passes through as sent.
export const responsesRequestSchema = z.looseObject({
  model: modelSchema,
  input: z.union([z.string(), z.array(z.unknown())]),
  instructions: z.string().nullish(),
  stream: z.boolean().optional(),
  max_output_tokens: z.number().int().positive().nullish(),
  tools: z.array(z.unknown()).optional(),
});

export type ResponsesRequest = z.infer<typeof responsesRequestSchema>;

// What the router is asked to serve: a chat completion, or a response.
export type RouteRequest =
  | { endpoint: "chat"; body: ChatCompletionRequest }
  | { endpoint: "responses"; body: ResponsesRequest };

export type OpenAIToolCall = z.infer<typeof toolCallSchema>;
export type ChatMessage = z.infer<typeof messageSchema>;
export type ChatCompletionRequest = z.infer<typeof chatRequestSchema>;

export interface ResolvedTarget {
  providerId: string;
  model: string;
  label: string;
}

export interface AttemptRecord {
  target: string;
  attempt: number;
  status?: number;
  durationMs: number;
  outcome: "success" | "retry" | "fallback" | "error" | "blocked" | "unsupported";
  errorType?: string;
  errorCode?: string;
  parameter?: string;
  retryDelayMs?: number;
  redactions?: number;
}

export interface RoutedResponse {
  response: Response;
  target: ResolvedTarget;
  attempts: AttemptRecord[];
  redactions: number;
  // In integer micro-dollars, when it is known before the headers are sent:
  // a priced completion that reported usage. Never for a stream.
  cost?: number;
}
