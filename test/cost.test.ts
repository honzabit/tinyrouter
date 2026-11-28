import { describe, expect, test } from "bun:test";
import { costMicros } from "../src/cost.ts";

describe("cost", () => {
  test("prices each kind of token, dollars per million being micro-dollars per token", () => {
    // 1000 * 0.15 + 0 + 500 * 0.6 = 150 + 300
    expect(costMicros({ prompt: 1000, cached: 0, completion: 500 }, { input: 0.15, output: 0.6 })).toBe(450);
  });

  test("takes cached tokens out of the prompt and prices them at the cached rate", () => {
    // 600 uncached * 2 + 400 cached * 0.5 + 100 * 8
    const price = { input: 2, cached_input: 0.5, output: 8 };
    expect(costMicros({ prompt: 1000, cached: 400, completion: 100 }, price)).toBe(1200 + 200 + 800);
  });

  test("charges cached tokens the input rate when the price names no cached rate", () => {
    expect(costMicros({ prompt: 1000, cached: 400, completion: 0 }, { input: 2, output: 8 })).toBe(2000);
  });

  test("rounds once, to whole micro-dollars", () => {
    // 3 * 0.075 = 0.225; 7 * 0.3 = 2.1; 2.325 rounds to 2.
    expect(costMicros({ prompt: 3, cached: 0, completion: 7 }, { input: 0.075, output: 0.3 })).toBe(2);
    // Floating-point noise must not tip an exact value over.
    expect(costMicros({ prompt: 3, cached: 0, completion: 0 }, { input: 0.1, output: 0 })).toBe(0);
    expect(costMicros({ prompt: 10, cached: 0, completion: 0 }, { input: 0.1, output: 0 })).toBe(1);
  });

  test("never prices more cached tokens than the prompt had", () => {
    expect(
      costMicros({ prompt: 10, cached: 50, completion: 0 }, { input: 1, cached_input: 0, output: 0 }),
    ).toBe(0);
  });
});
