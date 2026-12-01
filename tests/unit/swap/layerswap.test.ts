// Layerswap (D64) as this page builds it: keyless, straight to Layerswap's API, asked from EVM, Solana and TON sources
// only; its Depository the one EVM call target and spender; a TON payment a memo deposit no QR payer is offered. Fake
// network: /networks and /quote are stubbed — nothing reaches Layerswap.
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {CrossChainProvider, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {LAYERSWAP_DEPOSITORY} from "@anywalletkit/protocol-swap2-layerswap/config";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config";
import {DEFAULT_ON_PROVIDERS, buildProviders, layerswapSourceServed} from "../../../src/swap/providers";
import {LISTED_ONLY_VENUES, orderSpender, providerName, venueScope} from "../../../src/swap/providerMeta";
import {PREVIEW_VENUES} from "../../../src/swap/preview";
import {executionOf, toWebRoute} from "../../../src/swap/webRoute";
import {venueTrust} from "../../../src/swap/venues";
import {pinnedVenueOf, tronRule, venueRule} from "../../../src/execute/pins";
import {classifyRefusal} from "../../../src/swap/refusals";
import {qrRefusal, tonWalletRefusal} from "../../../src/screens/form/model";
import {APPROVE_GAS, TOKEN_TRANSFER_GAS, routeGasUnits} from "../../../src/swap/gas";
import {createProviderStores} from "../../../src/swap/stores";

const ARB = "eip155:42161";
const BASE = "eip155:8453";
const TON = "ton:-239";
const TRON = "tron:728126428";
const SOLANA = "solana:mainnet";
const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const NETWORKS = [
  {name: "ARBITRUM_MAINNET", type: "evm", chain_id: "42161", tokens: [{symbol: "USDC", contract: ARB_USDC, decimals: 6}]},
  {name: "BASE_MAINNET", type: "evm", chain_id: "8453", tokens: [{symbol: "USDC", contract: BASE_USDC, decimals: 6}]},
];

const calls: string[] = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes("/networks")) return new Response(JSON.stringify({data: NETWORKS}), {status: 200, headers: {"content-type": "application/json"}});
      if (url.includes("/quote"))
        return new Response(
          JSON.stringify({data: {quote: {receive_amount: 99.5, min_receive_amount: 99.4, total_fee_in_usd: 0.5, avg_completion_time: "00:00:15", integrator_fee_splits: [], path: [{provider: "layerswap"}]}}}),
          {status: 200, headers: {"content-type": "application/json"}},
        );
      return new Response("{}", {status: 404});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

function layerswap(): CrossChainProvider {
  const config = {...DEFAULT_RUNTIME_CONFIG, providers: {...DEFAULT_RUNTIME_CONFIG.providers, layerswap: true}};
  const p = buildProviders(config, createProviderStores(), {}).find((x) => x.name === "layerswap");
  if (!p) throw new Error("layerswap not built");
  return p;
}

const params = (over: Partial<QuoteParams> = {}): QuoteParams =>
  ({
    sourceChain: ARB,
    sourceToken: "USDC",
    destChain: BASE,
    destToken: BASE_USDC,
    amountIn: "100000000",
    destAddress: "",
    dry: true,
    ...over,
  }) as QuoteParams;

describe("Layerswap venue (D64)", () => {
  it("is built by default in every mode, keyless, named and badged as a checked API", () => {
    expect(DEFAULT_ON_PROVIDERS).toContain("layerswap");
    expect(DEFAULT_RUNTIME_CONFIG.providers.layerswap).toBe(true);
    expect(providerName("layerswap")).toBe("Layerswap");
    expect(venueTrust("layerswap")).toBe("provider-api");
    expect(PREVIEW_VENUES.has("layerswap")).toBe(true);
    expect(LISTED_ONLY_VENUES.has("layerswap")).toBe(true);
    const off = buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...DEFAULT_RUNTIME_CONFIG.providers, layerswap: false}}, createProviderStores(), {});
    expect(off.some((p) => p.name === "layerswap")).toBe(false);
  });

  it("is asked from EVM, Solana and TON only — never a Tron or Bitcoin source, which it still pays out on", async () => {
    const p = layerswap();
    expect([ARB, SOLANA, TON].every(layerswapSourceServed)).toBe(true);
    expect([TRON, "bitcoin:mainnet"].some(layerswapSourceServed)).toBe(false);
    expect(p.supportsChainPair?.(ARB, TRON)).toBe(true);
    expect(p.supportsChainPair?.(TRON, ARB)).toBe(false);
    expect(p.supportsRoute({chain: TRON, token: "USDT"}, {chain: ARB, token: ARB_USDC})).toBe(false);
    expect(p.supportsRoute({chain: "bitcoin:mainnet", token: "BTC"}, {chain: ARB, token: ARB_USDC})).toBe(false);
    const why: string[] = [];
    expect(await p.getQuote(params({sourceChain: TRON, sourceToken: "USDT", onRefusal: (r) => why.push(r)}))).toBeNull();
    expect(why).toEqual([`layerswap: not paid from ${TRON} here`]);
    expect(calls).toEqual([]);
  });

  it("prices a dry quote from GET /quote with no address, and the row is a wallet signature from EVM", async () => {
    const q = await layerswap().getQuote(params());
    expect(q).not.toBeNull();
    expect(q!.destAmount).toBe("99500000");
    expect(q!.minDestAmount).toBe("99400000");
    expect(q!.txRequest).toBeUndefined();
    // No transaction yet: the Depository (from the package) is named so the row counts the approval and reads an allowance.
    expect(q!.providerData?.approvalAddress).toBe(LAYERSWAP_DEPOSITORY);
    expect(routeGasUnits(q!, true)).toBe(TOKEN_TRANSFER_GAS + APPROVE_GAS);
    expect(calls.some((u) => u.startsWith("https://api.layerswap.io/api/v2/quote?") && u.includes("use_depository=true"))).toBe(true);
    expect(calls.every((u) => !/address/i.test(u))).toBe(true);
    const row = toWebRoute({...q!, tags: [], relativeValue: 0, netValueUsd: null}, {chain: ARB, isToken: true});
    expect(row.execution).toBe("calldata");
    expect(row.hasMemo).toBe(false);
  });

  it("keeps every member the engine and the status poller call, bound to the module's own instance", () => {
    const p = layerswap();
    for (const m of ["buildDeposit", "preflightDeposit", "notifyDeposit", "trackIntent", "describeActivity"] as const) expect(typeof p[m]).toBe("function");
    expect(p.ownGasEstimate).toBe(true);
    expect(p.enabled()).toBe(true);
  });

  it("names the pinned Depository as the spender a dry quote leaves out, where the package lists it", () => {
    expect(orderSpender("layerswap", ARB)?.toLowerCase()).toBe(LAYERSWAP_DEPOSITORY);
    expect(orderSpender("layerswap", "eip155:14")).toBeNull(); // Flare: no Depository
    expect(orderSpender("layerswap", SOLANA)).toBeNull();
  });

  it("the gate holds an EVM source to the Depository as call target and spender, and has no Tron rule", () => {
    const rule = venueRule("layerswap");
    expect(rule?.kind).toBe("pins");
    if (rule?.kind !== "pins") return;
    expect(rule.pins.callTargets(ARB)).toEqual([LAYERSWAP_DEPOSITORY]);
    expect(rule.pins.spenders(BASE)).toEqual([LAYERSWAP_DEPOSITORY]);
    expect(rule.pins.callTargets("eip155:14")).toEqual([]);
    expect(pinnedVenueOf(ARB, LAYERSWAP_DEPOSITORY)).toBe("layerswap");
    expect(tronRule("layerswap")).toBeUndefined();
  });

  it("from TON a route is a memo deposit a wallet signs — never offered to a QR payer; from Solana a signature", () => {
    expect(executionOf({provider: "layerswap"}, TON)).toBe("deposit");
    expect(executionOf({provider: "layerswap"}, SOLANA)).toBe("calldata");
    expect(executionOf({provider: "layerswap"}, ARB)).toBe("calldata");
    const ton = toWebRoute(
      {provider: "layerswap", depositMemo: null, sourceAmount: "1000000", destAmount: "990000", minDestAmount: "989000", feeUsd: 0.01, etaSeconds: 15, validUntilMs: 0, tags: [], relativeValue: 0, netValueUsd: null},
      {chain: TON, isToken: true},
    );
    expect(ton.execution).toBe("deposit");
    expect(ton.hasMemo).toBe(true);
    expect(qrRefusal(ton, "TON")?.reason).toBe("Needs a memo — not for QR payments");
    expect(tonWalletRefusal(ton, {contract: "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs"}, {caip2: ARB, contract: ARB_USDC})).toBeNull();
  });

  it("words its scope for a pair it wasn't asked for, and a rounding refusal as an amount problem", () => {
    const side = (caip2: string, family: string) => ({caip2, family, symbol: "USDC", contract: null});
    expect(venueScope("layerswap", side(ARB, "evm"), side(ARB, "evm"))).toBe("Between networks only");
    expect(venueScope("layerswap", side(TRON, "tron"), side(ARB, "evm"))).toBe("Not from Tron here");
    const r = classifyRefusal("layerswap", "layerswap: Layerswap takes amounts as a double: at most 15 significant digits — round the amount", undefined, "policy_refused");
    expect(r.category).toBe("amount");
    expect(r.reason).toBe("Round the amount");
  });
});
