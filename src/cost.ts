import type { Price } from "./config.ts";
import type { TokenUsage } from "./usage.ts";

// The cost of one answer in integer micro-dollars, from the usage the provider
// reported and nothing else: no estimate from the prompt, no guess for a body
// that ended without usage. A price in dollars per million tokens is exactly
// micro-dollars per token, so the arithmetic is one multiplication per kind.
//
// Cached tokens are part of the prompt count (OpenAI's convention, which the
// native adapters normalize to), so they are taken out of it and priced at the
// cached rate, or at the input rate when the price names none. Rounded once,
// at the end, so many small answers are not each rounded up or down.
export function costMicros(usage: TokenUsage, price: Price): number {
  const cached = Math.min(usage.cached, usage.prompt);
  const micros =
    (usage.prompt - cached) * price.input +
    cached * (price.cached_input ?? price.input) +
    usage.completion * price.output;
  return Math.round(micros);
}
