// The picker's order with imported tokens (D56): held first by value (imports included), then each network's imports
// right after its majors (native + USDC/USDT/USDT0), the rest in catalog order.
import {describe, expect, it} from "vitest";
import {TOKENS, chainBySlugWeb, importedToken, isMajorToken, pickerOrder, swapTokens, tokensOf} from "../../../src/catalog";
import type {Balance, Owners, Token} from "../../../src/contracts";

const EVM = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const OWNERS: Owners = {evm: EVM};
const ETH = chainBySlugWeb("ethereum")!;
const BASE = chainBySlugWeb("base")!;
const DRV = importedToken(ETH, "0xB1D1eae60EEA9525032a6DCb4c1CE336a1dE71BE", {decimals: 18, symbol: "DRV", name: "Derive"});
const FOLD = importedToken(ETH, "0xd084944d3c05CD115C09d072B9F44bA3E0E45921", {decimals: 18, symbol: "FOLD", name: "FOLD"});
const DEGEN = importedToken(BASE, "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", {decimals: 18, symbol: "DEGEN", name: "Degen"});

const loaded = (rows: Record<string, string>): Record<string, Balance> =>
  Object.fromEntries(Object.entries(rows).map(([k, amount]) => [k, {amount, state: "loaded"} satisfies Balance]));
const order = (imported: Token[], balances: Record<string, Balance> = {}, prices = {}, importedPrices = {}) =>
  pickerOrder(swapTokens(TOKENS, balances, prices, OWNERS), swapTokens(imported, balances, prices, OWNERS, importedPrices));
const chainKeys = (list: ReturnType<typeof order>, chain: string) => list.filter((t) => t.chain === chain).map((t) => t.key);

describe("isMajorToken", () => {
  it("is a native, a gas token or a leading stablecoin — never an import", () => {
    expect(tokensOf("ethereum").filter(isMajorToken).map((t) => t.symbol)).toEqual(["ETH", "USDC", "USDT"]);
    expect(tokensOf("arbitrum").filter(isMajorToken).map((t) => t.symbol)).toEqual(["ETH", "USDC", "USDT0"]);
    expect(isMajorToken({...DRV, catalogSymbol: "USDC"} as typeof DRV)).toBe(false);
  });
});

describe("pickerOrder", () => {
  it("puts a network's imports right after its majors when nothing is held (most recent import first)", () => {
    const list = order([FOLD, DRV, DEGEN]);
    expect(chainKeys(list, "ethereum").slice(0, 6)).toEqual(["ethereum:native", tokensOf("ethereum")[1]!.key, tokensOf("ethereum")[2]!.key, FOLD.key, DRV.key, tokensOf("ethereum")[3]!.key]);
    const base = chainKeys(list, "base");
    expect(base.indexOf(DEGEN.key)).toBe(tokensOf("base").filter(isMajorToken).length);
    // Nothing else moves: the list is the catalog plus the imports, each exactly once.
    expect(list).toHaveLength(TOKENS.length + 3);
    expect(list.filter((t) => !t.imported).map((t) => t.key)).toEqual(TOKENS.map((t) => t.key));
  });

  it("ranks a held import by its value with the held catalog tokens, above everything not held", () => {
    const usdc = tokensOf("ethereum")[1]!;
    const list = order([FOLD, DRV], loaded({"ethereum:native": "1000000000000000000", [usdc.key]: "12049000000", [DRV.key]: "35000000000000000000000"}), {ETH: 3000, USDC: 1}, {[DRV.key]: 0.36});
    expect(list.slice(0, 3).map((t) => t.key)).toEqual([DRV.key, usdc.key, "ethereum:native"]);
    // FOLD is not held: right after the network's majors that are not held (USDT here).
    expect(chainKeys(list, "ethereum").slice(3, 5)).toEqual([tokensOf("ethereum")[2]!.key, FOLD.key]);
  });

  it("keeps an unpriced held import above the tokens not held", () => {
    const list = order([DRV], loaded({"ethereum:native": "1000000000000000000", [DRV.key]: "5"}), {ETH: 3000});
    expect(list.slice(0, 2).map((t) => t.key)).toEqual(["ethereum:native", DRV.key]);
  });

  it("is the catalog order unchanged without imports", () => {
    expect(order([]).map((t) => t.key)).toEqual(swapTokens(TOKENS, {}, {}, OWNERS).map((t) => t.key));
  });
});
