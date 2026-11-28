import { describe, expect, test } from "bun:test";
import { bytesToTokens, estimatePromptTokens } from "../src/estimate.ts";
import { observeUsage } from "../src/usage.ts";

describe("token estimates", () => {
  test("counts four UTF-8 bytes a token, rounding up", () => {
    expect(bytesToTokens(0)).toBe(0);
    expect(bytesToTokens(1)).toBe(1);
    expect(bytesToTokens(8)).toBe(2);
  });

  test("estimates a prompt from its text, tool calls and tools", () => {
    expect(estimatePromptTokens({ model: "m", messages: [{ role: "user", content: "x".repeat(40) }] })).toBe(
      4 + 10,
    );
    const withParts = estimatePromptTokens({
      model: "m",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "abcd" },
            { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(100_000)}` } },
          ],
        },
      ],
    });
    // An image is a flat figure, not its base64 bytes.
    expect(withParts).toBe(4 + 1 + 1_500);
    const tools = [{ type: "function" as const, function: { name: "f" } }];
    expect(estimatePromptTokens({ model: "m", messages: [{ role: "user", content: "" }], tools })).toBe(
      4 + bytesToTokens(JSON.stringify(tools).length),
    );
  });

  test("counts the generated text a stream passed, across frames split between chunks", async () => {
    const frames = [
      'data: {"choices":[{"delta":{"content":"héllo"}}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"abc"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"f","arguments":"{}"}}]}}]}\n\n',
      ": keepalive\n\n",
      "data: [DONE]\n\n",
    ].join("");
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < frames.length; index += 7) {
          controller.enqueue(encoder.encode(frames.slice(index, index + 7)));
        }
        controller.close();
      },
    });
    let seen = -1;
    const observed = observeUsage(
      new Response(source, { headers: { "content-type": "text/event-stream" } }),
      () => {},
      (_end, _usage, body) => {
        seen = body.completionBytes;
      },
    );
    await observed.text();
    // "héllo" is six bytes.
    expect(seen).toBe(6 + 3 + 1 + 2);
  });
});
