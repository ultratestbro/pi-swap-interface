// 1inch Classic (D69) as this page builds it: Standard's slot (cp0x's proxy, placeholder key) and the module's own
// checks running here on what comes back — a tampered /swap answer (another router, receiver, minimum or a flag) is
// refused before a price is shown. Fake network: the /swap and /quote answers and the RPC are stubbed.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodeFunctionData} from "viem";
import type {CrossChainProvider, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {ONEINCH_CHAINS, ONEINCH_NATIVE, ONEINCH_ROUTER_ABI, ONEINCH_ROUTER_ARC, ONEINCH_ROUTER_HYPEREVM, ONEINCH_ROUTER_ROBINHOOD, ONEINCH_ROUTER_V6} from "@anywalletkit/protocol-swap2-1inch/router";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config";
import {venueRule} from "../../../src/execute/pins";
import {buildProviders, PROXY_KEY_PLACEHOLDER, STANDARD_ONLY_PROVIDERS} from "../../../src/swap/providers";
import {oneInchServes, orderSpender, providerName, venueScope} from "../../../src/swap/providerMeta";
import {PREVIEW_VENUES, KEYED_PREVIEW_VENUES} from "../../../src/swap/preview";
import {venueTrust} from "../../../src/swap/venues";
import {createProviderStores} from "../../../src/swap/stores";
import {PROVIDER_LOGOS} from "../../../src/ui/logos";

const SLOT = "https://api.test/api/v2/swap-web/venue/oneinch";
const ME = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const EVIL = "0x000000000000000000000000000000000000dEaD";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const EXECUTOR = "0x111116056ad60f0f4fb52d60852f9acd2fafca11";
const AMOUNT = 1_000_000n; // 1 USDC
const OUT = 684_039_915_260_346n; // ETH, net of 1inch's fee
const FEE_PERCENT = "0.30";

interface Tamper {
  router?: string;
  receiver?: string;
  min?: bigint;
  flags?: bigint;
}
let tamper: Tamper = {};
const calls: {url: string; headers: Record<string, string>}[] = [];

/** The generic swap() 1inch's /swap would encode for this request, with one field tampered at a time, plus its tag. */
function swapCall(slippageBps: number): string {
  const min = tamper.min ?? (OUT * BigInt(10_000 - slippageBps)) / 10_000n;
  const data = encodeFunctionData({
    abi: ONEINCH_ROUTER_ABI,
    functionName: "swap",
    args: [
      EXECUTOR,
      {srcToken: USDC, dstToken: ONEINCH_NATIVE, srcReceiver: EXECUTOR, dstReceiver: tamper.receiver ?? ME, amount: AMOUNT, minReturnAmount: min, flags: tamper.flags ?? 0n},
      "0x",
    ],
  } as never);
  return `${data}c6d1a0e9`;
}

beforeEach(() => {
  tamper = {};
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({url, headers: {...((init?.headers as Record<string, string>) ?? {})}});
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});
      if (url.startsWith(`${SLOT}/swap/v6.1/8453/swap?`)) {
        const slippage = Number(new URL(url).searchParams.get("slippage"));
        return json({dstAmount: OUT.toString(), tx: {from: ME, to: tamper.router ?? ONEINCH_ROUTER_V6, data: swapCall(Math.round(slippage * 100)), value: "0", gas: 0}});
      }
      if (url.startsWith(`${SLOT}/swap/v6.1/8453/quote?`)) {
        return json({dstAmount: "685405686989294", feeAmount: "3000", feeToken: USDC.toLowerCase(), feePercent: FEE_PERCENT});
      }
      return json({jsonrpc: "2.0", id: 1, error: {code: -32601, message: "not stubbed"}});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function oneinch(): CrossChainProvider {
  const off = Object.fromEntries(Object.keys(DEFAULT_RUNTIME_CONFIG.providers).map((k) => [k, false]));
  const providers = buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...off, oneinch: true} as never}, createProviderStores(), {oneinch: {base: SLOT, live: () => true}});
  expect(providers.map((p) => p.name)).toEqual(["oneinch"]);
  return providers[0]!;
}

const params = (over: Partial<QuoteParams> = {}): QuoteParams =>
  ({
    sourceChain: "eip155:8453",
    sourceToken: USDC,
    destChain: "eip155:8453",
    // The page names a native destination by the zero address (catalog destTokenId).
    destToken: "0x0000000000000000000000000000000000000000",
    amountIn: AMOUNT.toString(),
    destAddress: ME,
    refundAddress: ME,
    sender: ME,
    slippageBps: 50,
    dry: true,
    ...over,
  }) as QuoteParams;

describe("1inch Classic through cp0x's slot (D69)", () => {
  it("is a Standard-only venue, never built without its slot", () => {
    expect(STANDARD_ONLY_PROVIDERS).toContain("oneinch");
    const off = Object.fromEntries(Object.keys(DEFAULT_RUNTIME_CONFIG.providers).map((k) => [k, false]));
    expect(buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...off, oneinch: true} as never}, createProviderStores(), {}).map((p) => p.name)).toEqual([]);
    expect(providerName("oneinch")).toBe("1inch");
    expect(venueTrust("oneinch")).toBe("provider-api");
    expect(PROVIDER_LOGOS.has("oneinch")).toBe(true);
    // Previewed like 0x: only while cp0x's proxy carries it with cp0x's key.
    expect(PREVIEW_VENUES.has("oneinch") && KEYED_PREVIEW_VENUES.has("oneinch")).toBe(true);
  });

  it("asks /swap and /quote at the slot with the placeholder key only, never a fee or a referrer; 1inch's fee is itemized", async () => {
    const refusals: string[] = [];
    const q = await oneinch().getQuote(params({onRefusal: (r) => refusals.push(r)}));
    expect(refusals.join(' | ')).toBe('');
    expect(q?.destAmount).toBe(OUT.toString());
    expect(q?.fees).toEqual([expect.objectContaining({type: "protocol", included: true})]);
    const api = calls.filter((c) => c.url.startsWith(SLOT));
    expect(api.map((c) => c.url.slice(SLOT.length).split("?")[0]).sort()).toEqual(["/swap/v6.1/8453/quote", "/swap/v6.1/8453/swap"]);
    for (const c of api) {
      expect(c.headers.authorization).toBe(`Bearer ${PROXY_KEY_PLACEHOLDER}`);
      const qs = new URL(c.url).searchParams;
      for (const k of ["fee", "referrer", "permit", "usePermit2"]) expect(qs.has(k), k).toBe(false);
    }
  });

  it.each([
    ["another router", {router: EVIL}],
    ["another receiver", {receiver: EVIL}],
    ["a minimum under the slippage", {min: 1n}],
    ["a partial-fill flag", {flags: 1n}],
  ] as const)("refuses a /swap answer with %s before a price is shown", async (_what, t) => {
    tamper = t;
    const refusals: string[] = [];
    expect(await oneinch().getQuote(params({onRefusal: (r) => refusals.push(r)}))).toBeNull();
    expect(refusals.length).toBeGreaterThan(0);
  });

  it("is never asked between networks or off its fifteen chains (D71: ten more since 0.3.0)", () => {
    const p = oneinch();
    expect(p.supportsRoute({chain: "eip155:8453", token: USDC}, {chain: "eip155:42161", token: "ETH"})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:324", token: "USDC"}, {chain: "eip155:324", token: "ETH"})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:8453", token: USDC}, {chain: "eip155:8453", token: "ETH"})).toBe(true);
    expect(p.supportsRoute({chain: "eip155:43114", token: "USDC"}, {chain: "eip155:43114", token: "AVAX"})).toBe(true);
    const chains = [1, 56, 137, 4663, 8453, 42161, 10, 100, 59144, 43114, 146, 130, 143, 999, 5042];
    expect(Object.keys(ONEINCH_CHAINS).map(Number).sort((a, b) => a - b)).toEqual([...chains].sort((a, b) => a - b));
    expect(chains.map((c) => `eip155:${c}`).every(oneInchServes)).toBe(true);
    expect(oneInchServes("eip155:324")).toBe(false);
    const side = (caip2: string, contract?: string | null) => ({caip2, family: "evm", symbol: "USDC", contract});
    expect(venueScope("oneinch", side("eip155:8453"), side("eip155:1"))).toBe("Same-network swaps only");
    expect(venueScope("oneinch", side("eip155:324"), side("eip155:324"))).toBe("Not on this network");
    // Arc (D71): no native coin in the catalog (gas is USDC, swapped as its ERC-20), so the module refuses it either way.
    expect(venueScope("oneinch", side("eip155:5042", null), side("eip155:5042", USDC))).toBe("Not for the native coin on this network");
    expect(venueScope("oneinch", side("eip155:5042", USDC), side("eip155:5042", null))).toBe("Not for the native coin on this network");
    expect(venueScope("oneinch", side("eip155:146", null), side("eip155:146", USDC))).toBe("Doesn't cover this pair");
  });

  it("the gate trusts only the chain's pinned router, as call target and spender; the review names it before the live plan", () => {
    const rule = venueRule("oneinch");
    expect(rule?.kind).toBe("pins");
    if (rule?.kind !== "pins") return;
    expect(rule.pins.callTargets("eip155:8453")).toEqual([ONEINCH_ROUTER_V6]);
    expect(rule.pins.spenders("eip155:8453")).toEqual([ONEINCH_ROUTER_V6]);
    expect(rule.pins.callTargets("eip155:4663")).toEqual([ONEINCH_ROUTER_ROBINHOOD]);
    expect(rule.pins.callTargets("eip155:324")).toEqual([]);
    // D71: HyperEVM and Arc have their own router builds; the other new chains the canonical address.
    expect(rule.pins.callTargets("eip155:999")).toEqual([ONEINCH_ROUTER_HYPEREVM]);
    expect(rule.pins.spenders("eip155:5042")).toEqual([ONEINCH_ROUTER_ARC]);
    expect(rule.pins.callTargets("eip155:43114")).toEqual([ONEINCH_ROUTER_V6]);
    expect(rule.permit2).toBeUndefined();
    expect(orderSpender("oneinch", "eip155:8453")).toBe(ONEINCH_ROUTER_V6);
    expect(orderSpender("oneinch", "eip155:4663")).toBe(ONEINCH_ROUTER_ROBINHOOD);
    expect(orderSpender("oneinch", "eip155:999")).toBe(ONEINCH_ROUTER_HYPEREVM);
    expect(orderSpender("oneinch", "eip155:5042")).toBe(ONEINCH_ROUTER_ARC);
    expect(orderSpender("oneinch", "eip155:324")).toBeNull();
  });
});
