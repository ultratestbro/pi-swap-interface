// Nordstern (D72) as this page builds it: keyless, straight to Nordstern's API in every mode, the module's own checks
// on every answer, an exact approval to the chain's pinned router (never reused, revoked when unspent). Fake network:
// GET /aggregator and the RPC are stubbed — nothing reaches Nordstern or a chain.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {encodePacked} from "viem";
import type {CrossChainProvider, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {NORDSTERN_CHAINS, NORDSTERN_NATIVE, NORDSTERN_SWAP_SELECTOR} from "@anywalletkit/protocol-swap2-nordstern/pins";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config";
import {DEFAULT_ON_PROVIDERS, STANDARD_ONLY_PROVIDERS, buildProviders} from "../../../src/swap/providers";
import {nordsternRouter, nordsternServes, orderSpender, providerName, venueScope} from "../../../src/swap/providerMeta";
import {FILLS_DESTINATION, KEYED_PREVIEW_VENUES, PREVIEW_PLACEHOLDER, PREVIEW_VENUES} from "../../../src/swap/preview";
import {approvalPolicy, exactAllowanceOnlyOf, APPROVAL_REUSE_VENUES} from "../../../src/swap/approvals";
import {executionOf, toWebRoute} from "../../../src/swap/webRoute";
import {venueTrust} from "../../../src/swap/venues";
import {classifyRefusal} from "../../../src/swap/refusals";
import {APPROVE_GAS, routeGasUnits} from "../../../src/swap/gas";
import {createProviderStores} from "../../../src/swap/stores";
import {PROVIDER_LOGOS} from "../../../src/ui/logos";

const API = "https://api.nordstern.finance/aggregator/8453?";
const BASE = "eip155:8453";
const ROUTER = NORDSTERN_CHAINS[8453]!.router;
const RPC = DEFAULT_RUNTIME_CONFIG.evmRpc[8453]![0]!;
const ME = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const EVIL = "0x000000000000000000000000000000000000dEaD";
const EXECUTOR = "0x5ab4d1d33b5e5e8b1f8a4b1c2b0e5ff2d7a0c3e1";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const ZERO = "0x0000000000000000000000000000000000000000";
const AMOUNT = 100_000_000n; // 100 USDC
const OUT = 33_250_000_000_000_000n; // ETH
const minFor = (bps: number) => (OUT * BigInt(10_000 - bps) + 9_999n) / 10_000n;

interface Tamper {
  router?: string;
  recipient?: string;
  min?: bigint;
  answerMin?: bigint;
  feeField?: boolean;
  dst?: string;
}
let tamper: Tamper = {};
const calls: {url: string; method: string; headers: Record<string, string>; body?: string}[] = [];

/** IceCreamSwap() in the router's packed layout (as nordsternGate.test.ts), for the request in the query. */
function swapData(recipient: string, min: bigint): string {
  const packed = encodePacked(
    ["uint16", "address", "uint128", "uint128", "uint8", "address", "address", "address", "address"],
    [7, EXECUTOR, AMOUNT, min, 6, EXECUTOR, recipient as `0x${string}`, USDC, NORDSTERN_NATIVE],
  );
  return `${NORDSTERN_SWAP_SELECTOR}${packed.slice(2)}aabbcc`;
}

beforeEach(() => {
  tamper = {};
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({url, method: init?.method ?? "GET", headers: {...((init?.headers as Record<string, string>) ?? {})}, ...(typeof init?.body === "string" ? {body: init.body} : {})});
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});
      if (url.startsWith(API)) {
        const q = new URL(url).searchParams;
        const bps = Math.round(Number(q.get("slippage")) * 100);
        const min = tamper.min ?? minFor(bps);
        return json({
          src: q.get("src"),
          dst: tamper.dst ?? q.get("dst"),
          fromAmount: q.get("amount"),
          toAmount: OUT.toString(),
          minToAmount: (tamper.answerMin ?? min).toString(),
          gasEstimate: "180000",
          simulationBlock: 23_000_000,
          swaps: [{route: [{type: "uniswap_v3"}]}],
          ...(tamper.feeField ? {convenienceFee: "1"} : {}),
          tx: {to: tamper.router ?? ROUTER, data: swapData(tamper.recipient ?? q.get("recipient")!, min), value: "0"},
        });
      }
      // RPC: the router's code is not the pinned build here, so a live quote that gets this far is refused [router-code].
      return json({jsonrpc: "2.0", id: 1, result: "0x6000"});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function nordstern(extras: Parameters<typeof buildProviders>[2] = {}): CrossChainProvider {
  const off = Object.fromEntries(Object.keys(DEFAULT_RUNTIME_CONFIG.providers).map((k) => [k, false]));
  const providers = buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...off, nordstern: true} as never}, createProviderStores(), extras);
  expect(providers.map((p) => p.name)).toEqual(["nordstern"]);
  return providers[0]!;
}

const params = (over: Partial<QuoteParams> = {}): QuoteParams =>
  ({
    sourceChain: BASE,
    sourceToken: USDC,
    destChain: BASE,
    destToken: ZERO,
    amountIn: AMOUNT.toString(),
    destAddress: "",
    slippageBps: 50,
    dry: true,
    ...over,
  }) as QuoteParams;

const live = (over: Partial<QuoteParams> = {}) => params({destAddress: ME, refundAddress: ME, sender: ME, minAmountOut: minFor(50).toString(), dry: false, ...over});

describe("Nordstern venue (D72)", () => {
  it("is built by default in every mode — Public, Custom and Standard alike — named, badged and tiled", () => {
    expect(DEFAULT_ON_PROVIDERS).toContain("nordstern");
    expect(STANDARD_ONLY_PROVIDERS).not.toContain("nordstern");
    expect(DEFAULT_RUNTIME_CONFIG.providers.nordstern).toBe(true);
    // Asked among the same-network on-chain venues, right after KyberSwap.
    expect(DEFAULT_ON_PROVIDERS.indexOf("nordstern")).toBe(DEFAULT_ON_PROVIDERS.indexOf("kyberswap") + 1);
    expect(providerName("nordstern")).toBe("Nordstern");
    expect(venueTrust("nordstern")).toBe("provider-api");
    expect(PROVIDER_LOGOS.has("nordstern")).toBe(true);
    // Standard's slots don't change it: the same direct build.
    expect(buildProviders(DEFAULT_RUNTIME_CONFIG, createProviderStores(), {kyberswap: {base: "https://api.test/venue/kyberswap", live: () => true}}).some((p) => p.name === "nordstern")).toBe(true);
    expect(buildProviders(DEFAULT_RUNTIME_CONFIG, createProviderStores(), {}).some((p) => p.name === "nordstern")).toBe(true);
    // Settings' toggle turns it off.
    const off = buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...DEFAULT_RUNTIME_CONFIG.providers, nordstern: false}}, createProviderStores(), {});
    expect(off.some((p) => p.name === "nordstern")).toBe(false);
  });

  it("previews with its own placeholder (the EVM sample), not cp0x's keyed path", () => {
    expect(PREVIEW_VENUES.has("nordstern")).toBe(true);
    expect(KEYED_PREVIEW_VENUES.has("nordstern")).toBe(false);
    expect(FILLS_DESTINATION.has("nordstern")).toBe(false);
  });

  it("prices a dry quote from one GET /aggregator: no key, no Referer, no fee or sender; the row is a wallet signature naming the pinned router", async () => {
    const why: string[] = [];
    const q = await nordstern().getQuote(params({onRefusal: (r) => why.push(r)}));
    expect(why).toEqual([]);
    expect(q).not.toBeNull();
    expect(q!.destAmount).toBe(OUT.toString());
    expect(q!.minDestAmount).toBe(minFor(50).toString());
    expect(q!.txRequest).toBeUndefined();
    expect(q!.providerData?.approvalAddress).toBe(ROUTER);
    expect(routeGasUnits(q!, true)).toBeGreaterThanOrEqual(APPROVE_GAS);
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.method).toBe("GET");
    expect(Object.keys(c.headers).map((k) => k.toLowerCase())).toEqual(["accept"]);
    const qs = new URL(c.url).searchParams;
    expect([...qs.keys()].sort()).toEqual(["amount", "dst", "recipient", "slippage", "src"]);
    expect(qs.get("dst")).toBe(NORDSTERN_NATIVE);
    expect(qs.get("slippage")).toBe("0.50");
    // A blank recipient is priced for the module's own placeholder: the page's EVM sample, scrubbed from any text.
    expect(qs.get("recipient")).toBe(PREVIEW_PLACEHOLDER.evm);
    const row = toWebRoute({...q!, tags: [], relativeValue: 0, netValueUsd: null}, {chain: BASE, isToken: true});
    expect(row.execution).toBe("calldata");
    expect(row.approvalSpender).toBe(ROUTER);
    expect(executionOf({provider: "nordstern"}, BASE)).toBe("calldata");
  });

  it("holds every approval to exactly the input, revoked when unspent, whatever the Approvals settings", () => {
    const p = nordstern();
    expect(exactAllowanceOnlyOf(p, BASE)).toBe(true);
    expect(exactAllowanceOnlyOf(p, "eip155:1")).toBe(true);
    expect(APPROVAL_REUSE_VENUES.has("nordstern")).toBe(false);
    const usdc = {family: "evm", contract: USDC} as const;
    expect(approvalPolicy({reuse: true, keepUnspent: true}, "nordstern", usdc, exactAllowanceOnlyOf(p, BASE))).toEqual({reuseAllowance: false, keepUnspent: false});
  });

  it("keeps every member the engine calls, bound to the module's own instance", () => {
    const p = nordstern();
    for (const m of ["buildDeposit", "preflightDeposit", "trackIntent", "describeActivity"] as const) expect(typeof p[m]).toBe("function");
    expect(p.ownGasEstimate).toBe(true);
    expect(p.supportsSameChain).toBe(true);
    expect(p.enabled()).toBe(true);
  });

  it.each([
    ["another router", {router: EVIL}, /router-mismatch/],
    ["another recipient in the calldata", {recipient: EVIL}, /\[recipient\]/],
    ["a minimum under the asked slippage", {min: 1n, answerMin: 1n}, /minimum-slippage|minimum-floor/],
    ["a calldata minimum that isn't the answer's", {min: minFor(50) + 1n, answerMin: minFor(50)}, /minimum-mismatch/],
    ["a fee field", {feeField: true}, /fee-field/],
    ["another output token", {dst: EVIL}, /echo-dst/],
  ] as const)("refuses a live answer with %s before any chain read", async (_what, t, code) => {
    tamper = t;
    const why: string[] = [];
    expect(await nordstern().getQuote(live({onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join(" | ")).toMatch(code);
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("reads the router's code over the page's own RPC before a live quote is offered: a router that isn't the pinned build is refused", async () => {
    const why: string[] = [];
    expect(await nordstern().getQuote(live({onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why.join(" | ")).toMatch(/router-code/);
    const rpc = calls.filter((c) => c.method === "POST");
    expect(rpc[0]?.url).toBe(RPC);
    expect(rpc.some((c) => c.body?.includes('"eth_getCode"') && c.body.toLowerCase().includes(ROUTER.toLowerCase()))).toBe(true);
  });

  it("is never asked between networks, off its 26 chains, for a wrap, or for Celo's native coin", () => {
    const p = nordstern();
    expect(Object.keys(NORDSTERN_CHAINS)).toHaveLength(26);
    expect(Object.keys(NORDSTERN_CHAINS).every((id) => nordsternServes(`eip155:${id}`))).toBe(true);
    expect(p.supportsRoute({chain: BASE, token: USDC}, {chain: "eip155:42161", token: "ETH"})).toBe(false);
    expect(p.supportsRoute({chain: "eip155:324", token: "USDC"}, {chain: "eip155:324", token: "ETH"})).toBe(false);
    expect(p.supportsRoute({chain: BASE, token: USDC}, {chain: BASE, token: "ETH"})).toBe(true);
    expect(p.supportsRoute({chain: BASE, token: "ETH"}, {chain: BASE, token: "WETH"})).toBe(false);
    expect(p.supportsRoute({chain: BASE, token: ZERO}, {chain: BASE, token: "0x4200000000000000000000000000000000000006"})).toBe(false);
    // Celo: "CELO" is its ERC-20 (the catalog's), the native sentinel is never asked.
    expect(p.supportsRoute({chain: "eip155:42220", token: ZERO}, {chain: "eip155:42220", token: "USDC"})).toBe(false);
    const side = (caip2: string, contract: string | null = USDC) => ({caip2, family: "evm", symbol: "USDC", contract});
    expect(venueScope("nordstern", side(BASE), side("eip155:1"))).toBe("Same-network swaps only");
    expect(venueScope("nordstern", side("eip155:324"), side("eip155:324"))).toBe("Not on this network");
    expect(venueScope("nordstern", side("eip155:42220", null), side("eip155:42220"))).toBe("Not for the native coin on this network");
    expect(venueScope("nordstern", side(BASE, null), side(BASE))).toBe("Doesn't cover this pair");
  });

  it("names the chain's pinned router as the spender a dry quote leaves out — from the package, per chain", () => {
    expect(orderSpender("nordstern", BASE)).toBe(ROUTER);
    expect(orderSpender("nordstern", "eip155:1")).toBe(NORDSTERN_CHAINS[1]!.router);
    expect(orderSpender("nordstern", "eip155:4663")).toBe(NORDSTERN_CHAINS[4663]!.router);
    expect(orderSpender("nordstern", "eip155:324")).toBeNull();
    expect(orderSpender("nordstern", "solana:mainnet")).toBeNull();
    expect(nordsternRouter("eip155:10")).toBe(NORDSTERN_CHAINS[10]!.router);
  });

  it("words an unreachable API and a missing RPC as such", () => {
    const api = classifyRefusal("nordstern", "nordstern: API unreachable (TypeError) [api-unreachable]", undefined, "upstream_unavailable");
    expect(api.category).toBe("unreachable");
    expect(api.detail).toMatch(/Nordstern's API/);
    const rpc = classifyRefusal("nordstern", "nordstern: no RPC answered on chain 8453 (HTTP 503) [rpc-unavailable]", undefined, "upstream_unavailable");
    expect(rpc.reason).toBe("No RPC answered — tap refresh");
    const none = classifyRefusal("nordstern", "nordstern: no RPC configured for Base: a Nordstern swap is checked on-chain and simulated before it is signed [no-rpc]", undefined, "upstream_unavailable");
    expect(none.category).toBe("setup");
  });
});
