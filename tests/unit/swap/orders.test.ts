// D70: 1inch Fusion and UniswapX as this page builds them — Standard only, each through its cp0x slot, off by default
// until the owner's funded run; the engine's Permit2-order hooks survive the page's wrappers.
import {describe, expect, it} from "vitest";
import {PERMIT2_ADDRESS} from "@anywalletkit/protocol-swap2-core/util";
import {ONEINCH_ROUTER_ARC, ONEINCH_ROUTER_HYPEREVM, ONEINCH_ROUTER_V6} from "@anywalletkit/protocol-swap2-1inch/router";
import {FUSION_SETTLEMENTS} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {UNISWAPX_REACTORS} from "@anywalletkit/protocol-swap2-uniswapx/provider";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config";
import {buildProviders, STANDARD_ONLY_PROVIDERS} from "../../../src/swap/providers";
import {ORDER_VENUES, fusionServes, orderSpender, providerName, uniswapXServes, venueScope} from "../../../src/swap/providerMeta";
import {createProviderStores} from "../../../src/swap/stores";
import {classifyRefusal} from "../../../src/swap/refusals";
import {PROVIDER_LOGOS} from "../../../src/ui/logos";

const SLOT = (v: string) => ({base: `https://api.test/api/v2/swap-web/venue/${v}`, live: () => true});
const only = (...names: string[]) => ({
  ...DEFAULT_RUNTIME_CONFIG,
  providers: {...Object.fromEntries(Object.keys(DEFAULT_RUNTIME_CONFIG.providers).map((k) => [k, names.includes(k)]))} as never,
});
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

describe("1inch Fusion and UniswapX (D70)", () => {
  it("are Standard-only, off by default, and built only with their slot", () => {
    expect(STANDARD_ONLY_PROVIDERS).toEqual(expect.arrayContaining(["oneinch_fusion", "uniswapx"]));
    expect(DEFAULT_RUNTIME_CONFIG.providers.oneinch_fusion).toBe(false);
    expect(DEFAULT_RUNTIME_CONFIG.providers.uniswapx).toBe(false);
    const cfg = only("oneinch_fusion", "uniswapx");
    expect(buildProviders(cfg, createProviderStores(), {}).map((p) => p.name)).toEqual([]);
    // Fusion rides 1inch's slot (the same proxy venue); UniswapX has its own.
    const built = buildProviders(cfg, createProviderStores(), {oneinch: SLOT("oneinch"), uniswapx: SLOT("uniswapx")});
    expect(built.map((p) => p.name)).toEqual(["oneinch_fusion", "uniswapx"]);
  });

  it("UniswapX keeps the engine's Permit2-order hooks through the page's wrappers (without them every order is refused)", () => {
    const [ux] = buildProviders(only("uniswapx"), createProviderStores(), {uniswapx: SLOT("uniswapx")});
    expect(typeof ux?.verifyPermit2Order).toBe("function");
    expect(ux?.permit2OrderSpenders?.("eip155:8453")).toEqual(Object.values(UNISWAPX_REACTORS[8453]!));
  });

  it("are order venues, named, with tiles, and approve the router (Fusion) or Permit2 (UniswapX)", () => {
    expect(ORDER_VENUES.has("oneinch_fusion") && ORDER_VENUES.has("uniswapx")).toBe(true);
    expect([providerName("oneinch_fusion"), providerName("uniswapx")]).toEqual(["1inch Fusion", "UniswapX"]);
    expect(PROVIDER_LOGOS.has("oneinch_fusion") && PROVIDER_LOGOS.has("uniswapx")).toBe(true);
    expect(orderSpender("oneinch_fusion", "eip155:8453")).toBe(ONEINCH_ROUTER_V6);
    expect(orderSpender("uniswapx", "eip155:42161")).toBe(PERMIT2_ADDRESS);
    expect(orderSpender("uniswapx", "eip155:137")).toBeNull(); // Polygon: the API serves no UniswapX there
    expect(orderSpender("oneinch_fusion", "eip155:324")).toBeNull();
  });

  it("D71: Fusion on all fifteen 1inch chains (its own router on HyperEVM and Arc), UniswapX also on Avalanche and Arc", () => {
    const chains = [1, 56, 137, 4663, 8453, 42161, 10, 100, 59144, 43114, 146, 130, 143, 999, 5042];
    expect(chains.every((c) => fusionServes(`eip155:${c}`) && FUSION_SETTLEMENTS[c]!.length > 0)).toBe(true);
    expect(fusionServes("eip155:324")).toBe(false);
    expect(orderSpender("oneinch_fusion", "eip155:42161")).toBe(ONEINCH_ROUTER_V6);
    expect(orderSpender("oneinch_fusion", "eip155:999")).toBe(ONEINCH_ROUTER_HYPEREVM);
    expect(orderSpender("oneinch_fusion", "eip155:5042")).toBe(ONEINCH_ROUTER_ARC);
    expect(["eip155:43114", "eip155:5042"].every(uniswapXServes)).toBe(true);
    expect(orderSpender("uniswapx", "eip155:5042")).toBe(PERMIT2_ADDRESS);
    const side = (caip2: string, contract: string | null) => ({caip2, family: "evm", symbol: "X", contract});
    const ARC_USDC = "0x3600000000000000000000000000000000000000";
    for (const v of ["oneinch_fusion", "uniswapx"]) {
      expect(venueScope(v, side("eip155:5042", ARC_USDC), side("eip155:5042", null))).toBe("Not for the native coin on this network");
      expect(venueScope(v, side("eip155:43114", USDC), side("eip155:43114", null))).toBe("Doesn't cover this pair");
    }
  });

  it("sell tokens only, on one network", () => {
    const side = (caip2: string, contract: string | null) => ({caip2, family: "evm", symbol: "X", contract});
    expect(venueScope("uniswapx", side("eip155:8453", null), side("eip155:8453", USDC))).toBe("Sells tokens only, not the native coin");
    expect(venueScope("oneinch_fusion", side("eip155:8453", USDC), side("eip155:1", null))).toBe("Same-network swaps only");
    expect(venueScope("uniswapx", side("eip155:137", USDC), side("eip155:137", null))).toBe("Not on this network");
  });

  it("reads Fusion's slippage need from its refusal, whatever the chain's margin (D71)", () => {
    // Verbatim from the module on Avalanche, 100 USDC at 0.30 % (live 2026-12-08).
    const avax = classifyRefusal("oneinch_fusion", "1inch fusion: the auction ends 68 bps under the quote, beyond the 30 bps slippage", undefined, "price_check_failed");
    expect(avax.reason).toBe("Needs a max slippage of at least 0.69%");
    const at = (end: number, slip: number) =>
      classifyRefusal("oneinch_fusion", `oneinch_fusion: the auction ends ${end} bps under the quote, beyond the ${slip} bps slippage`, undefined, "price_check_failed");
    expect(at(50, 10).reason).toBe("Needs a max slippage of at least 0.51%");
    const sonic = at(140, 100);
    expect(sonic.reason).toBe("Needs a max slippage of at least 1.41%");
    expect(sonic.detail).toMatch(/end 1\.40% under its quote, more than your 1\.00% max slippage/);
    expect(at(161, 150).reason).toBe("Needs a max slippage of at least 1.62%");
  });
});
