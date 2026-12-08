// @vitest-environment node
/**
 * D71: the Fusion order's extension reaches the gate on the ENGINE's plan, not only in hand-built ones
 * (orderGate.test.ts `carried`). The page's own Fusion provider (buildProviders, cp0x's slot, fetch faked with a
 * quoter answer shaped like 1inch's) runs through the swap2 engine as executeSwap runs it (RouterSwap2Protocol,
 * engineConfig, the reviewed venue only); `reviewExecution` receives the plan, which must carry exactly the extension
 * the provider built, and `fusionProblem` must pass it. The review hook then stops the swap: nothing is signed or sent.
 * If a later swap2-core drops `typed-order.orderExtension`, this fails.
 */
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {CrossChainRouter, RouterSwap2Protocol} from "@anywalletkit/protocol-swap2-router";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import type {CrossChainProvider, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import {FUSION_SETTLEMENTS} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {ONEINCH_ROUTER_V6} from "@anywalletkit/protocol-swap2-1inch/router";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config";
import type {ReviewedSwap} from "../../../src/contracts/execution";
import {engineConfig} from "../../../src/execute/execute";
import {checkPlanBrowser, fusionProblem, SwapReviewMismatch} from "../../../src/execute/gate";
import {venueRule} from "../../../src/execute/pins";
import {buildProviders} from "../../../src/swap/providers";
import {createProviderStores} from "../../../src/swap/stores";

const SLOT = "https://api.test/api/v2/swap-web/venue/oneinch";
const BASE = "eip155:8453";
const ME = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const AMOUNT = 500_000_000n; // 500 USDC
const END = 150_000_000_000_000_000n; // 0.15 WETH, the auction's end (the order's minimum)
const START = END + END / 400n; // 0.25 % above it

/** A quoter answer shaped like 1inch's /quote/receive (the fields the module reads), the pinned settlement on Base. */
const quoterAnswer = () => {
  const preset = {
    auctionDuration: 180,
    startAuctionIn: 12,
    initialRateBump: 25_000,
    auctionStartAmount: START.toString(),
    auctionEndAmount: END.toString(),
    points: [],
    allowPartialFills: false,
    allowMultipleFills: false,
    gasCost: {gasBumpEstimate: 0, gasPriceEstimate: "0"},
    exclusiveResolver: null,
  };
  return {
    quoteId: "q-fusion-plan",
    fromTokenAmount: AMOUNT.toString(),
    toTokenAmount: START.toString(),
    marketAmount: START.toString(),
    settlementAddress: FUSION_SETTLEMENTS[8453]![0],
    whitelist: ["0x00000000000000000000000000000000000000a1"],
    presets: {fast: preset},
    recommended_preset: "fast",
    fee: {receiver: "0x00000000000000000000000000000000000000fe", bps: 30, whitelistDiscountPercent: 0},
  };
};

const asked: string[] = [];
beforeEach(() => {
  asked.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (url.startsWith(`${SLOT}/fusion/quoter/v2.0/8453/quote/receive?`)) return new Response(JSON.stringify(quoterAnswer()), {status: 200, headers: {"content-type": "application/json"}});
      return new Response(JSON.stringify({error: "not stubbed"}), {status: 404, headers: {"content-type": "application/json"}});
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const reviewed: ReviewedSwap = {
  provider: "oneinch_fusion",
  fromChain: BASE,
  fromContract: USDC,
  amountIn: AMOUNT,
  destChain: BASE,
  destToken: WETH,
  recipient: ME,
  refundAddress: ME,
  minOut: END,
  slippageBps: 100,
  approvalSpender: ONEINCH_ROUTER_V6,
  nativeFee: 0n,
};

/** The page's Fusion provider as providers.ts builds it, with every `buildDeposit` answer it gave recorded. */
function pageFusion(): {provider: CrossChainProvider; builds: UnsignedTx[]} {
  const off = Object.fromEntries(Object.keys(DEFAULT_RUNTIME_CONFIG.providers).map((k) => [k, false]));
  const [p] = buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...off, oneinch_fusion: true} as never}, createProviderStores(), {
    oneinch: {base: SLOT, live: () => true},
  });
  expect(p?.name).toBe("oneinch_fusion");
  const builds: UnsignedTx[] = [];
  const build = p!.buildDeposit.bind(p);
  // Observes only: the provider object itself is the page's, the router binds this member as it would the original.
  p!.buildDeposit = async (q) => {
    const tx = await build(q);
    builds.push(tx);
    return tx;
  };
  return {provider: p!, builds};
}

/** An account that reads (a balance, no allowance) and refuses to sign or send anything. */
const account = {
  getAddress: async () => ME,
  getChainId: async () => 8453,
  getBalance: async () => 10n ** 18n,
  getTokenBalance: async () => AMOUNT * 10n,
  getAllowance: async () => 0n,
  getTokenInfo: async (t: string) => ({address: t, decimals: 6}),
  quoteSendTransaction: async () => ({fee: 1_000n}),
  sendTransaction: async () => {
    throw new Error("nothing may be sent in this test");
  },
  waitForTransaction: async () => {},
  signTypedData: async () => {
    throw new Error("nothing may be signed in this test");
  },
};

describe("1inch Fusion through the swap2 engine (D71): the plan carries the order's extension", () => {
  it("the engine's plan holds exactly the extension the page's provider built, and the gate passes that plan", async () => {
    const {provider, builds} = pageFusion();
    const STOP = "stopped at the review (test)";
    let plan: Swap2ExecutionPlan | undefined;
    const protocol = new RouterSwap2Protocol(
      account as never,
      engineConfig({
        fromChain: BASE,
        router: new CrossChainRouter([provider]).only("oneinch_fusion"),
        reviewExecution: (p) => {
          plan = p;
          const why = checkPlanBrowser(p, reviewed, venueRule("oneinch_fusion"));
          if (why) throw new SwapReviewMismatch(why);
          throw new Error(STOP);
        },
      }),
    );
    const error = await protocol
      .swap2({fromToken: "USDC", toToken: WETH, fromTokenAmount: AMOUNT, recipient: ME, refundAddress: ME, minAmountOut: END, slippage: 0.01})
      .then(() => null, (e: unknown) => e as Error);

    expect(error?.message).toContain(STOP);
    expect(asked.some((u) => u.startsWith(`${SLOT}/fusion/quoter/v2.0/8453/quote/receive?`))).toBe(true);
    expect(asked.some((u) => u.includes("/order/submit"))).toBe(false);
    expect(builds).toHaveLength(1);
    const tx = builds[0]!;
    expect(tx.orderExtension).toMatch(/^0x[0-9a-f]+$/i);
    expect(plan?.source.kind).toBe("typed-order");
    if (plan?.source.kind !== "typed-order") return;
    expect(plan.source.typedData).toBe(tx.typedData);
    expect(plan.source.orderExtension).toBe(tx.orderExtension);
    expect(fusionProblem(plan, reviewed)).toBeNull();
  });
});
