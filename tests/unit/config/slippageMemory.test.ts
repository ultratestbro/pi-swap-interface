// The slippage remembered per token pair (D58): both directions, newest first, capped, Auto forgets, storage guarded.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {
  SLIPPAGE_MEMORY_CAP,
  SLIPPAGE_MEMORY_KEY,
  parseSlippageMemory,
  rememberSlippage,
  rememberedSlippage,
  resetSlippageMemory,
  slippagePairKey,
} from "../../../src/config";

const DRV = "ethereum:0xb1d1eae60eea9525032a6dcb4c1ce336a1de71be";
const USDC = "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ETH = "ethereum:native";

beforeEach(() => {
  localStorage.clear();
  resetSlippageMemory();
});
afterEach(() => vi.restoreAllMocks());

describe("slippage memory", () => {
  it("is Auto (null) for a pair never customized", () => {
    expect(rememberedSlippage(DRV, USDC)).toBeNull();
  });

  it("remembers a custom slippage for the pair, in both directions, and across page loads", () => {
    rememberSlippage(DRV, USDC, 5);
    expect(rememberedSlippage(DRV, USDC)).toBe(5);
    expect(rememberedSlippage(USDC, DRV)).toBe(5);
    expect(rememberedSlippage(ETH, USDC)).toBeNull();
    resetSlippageMemory();
    expect(rememberedSlippage(USDC, DRV)).toBe(5);
    expect(JSON.parse(localStorage.getItem(SLIPPAGE_MEMORY_KEY)!)).toEqual([[slippagePairKey(DRV, USDC), 5]]);
  });

  it("a new choice replaces the pair's; choosing Auto again forgets it", () => {
    rememberSlippage(DRV, USDC, 5);
    rememberSlippage(USDC, DRV, 30);
    expect(rememberedSlippage(DRV, USDC)).toBe(30);
    rememberSlippage(DRV, USDC, null);
    expect(rememberedSlippage(DRV, USDC)).toBeNull();
    expect(localStorage.getItem(SLIPPAGE_MEMORY_KEY)).toBeNull();
  });

  it(`keeps the ${SLIPPAGE_MEMORY_CAP} most recent pairs, dropping the oldest`, () => {
    for (let i = 0; i <= SLIPPAGE_MEMORY_CAP; i++) rememberSlippage(`base:0x${String(i).padStart(40, "0")}`, USDC, 10);
    expect(rememberedSlippage(`base:0x${"0".repeat(40)}`, USDC)).toBeNull();
    expect(rememberedSlippage(`base:0x${String(1).padStart(40, "0")}`, USDC)).toBe(10);
    expect(rememberedSlippage(`base:0x${String(SLIPPAGE_MEMORY_CAP).padStart(40, "0")}`, USDC)).toBe(10);
    expect(JSON.parse(localStorage.getItem(SLIPPAGE_MEMORY_KEY)!)).toHaveLength(SLIPPAGE_MEMORY_CAP);
  });

  it("reads another tab's write before writing its own", () => {
    rememberSlippage(DRV, USDC, 5);
    localStorage.setItem(SLIPPAGE_MEMORY_KEY, JSON.stringify([[slippagePairKey(ETH, USDC), 1], [slippagePairKey(DRV, USDC), 5]]));
    rememberSlippage(ETH, DRV, 30);
    expect(JSON.parse(localStorage.getItem(SLIPPAGE_MEMORY_KEY)!).map((e: [string, number]) => e[1])).toEqual([30, 1, 5]);
  });

  it("drops malformed or out-of-range entries and duplicates; an unreadable store is empty", () => {
    expect(parseSlippageMemory([["a|b", 5], ["a|b", 9], ["c|d", 0], ["e|f", 5001], ["g|h", 1.5], ["nopipe", 5], "x", ["i|j", 5000]])).toEqual([
      ["a|b", 5],
      ["i|j", 5000],
    ]);
    expect(parseSlippageMemory({})).toEqual([]);
    localStorage.setItem(SLIPPAGE_MEMORY_KEY, "{not json");
    expect(rememberedSlippage(DRV, USDC)).toBeNull();
    // An invalid choice is never stored.
    rememberSlippage(DRV, USDC, 0);
    expect(rememberedSlippage(DRV, USDC)).toBeNull();
  });

  it("a browser that refuses storage still remembers for this page", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    expect(() => rememberSlippage(DRV, USDC, 5)).not.toThrow();
    expect(rememberedSlippage(DRV, USDC)).toBe(5);
  });
});
