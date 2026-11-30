// Ported from cp0x-elysium apps/mobile/lib/swap/gas.test.ts @756b115 (import paths changed).
import {describe, expect, it} from "vitest";
import type {CrossChainProvider} from "@anywalletkit/protocol-swap2-core/types";
import {CrossChainRouter} from "@anywalletkit/protocol-swap2-router/router";
import {usdValue} from "@anywalletkit/protocol-swap2-router/value";
import {
  APPROVE_GAS,
  CALL_GAS,
  gasCostUsd,
  gasPricer,
  NATIVE_TRANSFER_GAS,
  ROUTER_RANKING,
  routeGasExpected,
  routeGasUnits,
  statedGas,
  TOKEN_TRANSFER_GAS,
} from "../../../src/swap/gas";
import {toRouteView} from "../../../src/swap/routes";
import {gasBound} from "../../../src/swap/math";

describe("routeGasUnits", () => {
  it("takes the quote's gas limit and adds an approval for a token source", () => {
    // Shapes from production dry quotes (USDT → USDC on Ethereum).
    const fynd = {txRequest: {gasLimit: "289489", approvalAddress: "0x1644", to: "0x1644"}};
    const uniswap = {txRequest: {gasLimit: "377659", approvalAddress: "0x68b3", to: "0x68b3"}};
    expect(routeGasUnits(fynd, true)).toBe(289_489n + APPROVE_GAS);
    expect(routeGasUnits(uniswap, true)).toBe(377_659n + APPROVE_GAS);
    expect(routeGasUnits(fynd, false)).toBe(289_489n);
  });

  it("prices a deposit-address route as a transfer, a limit-less call as a contract call", () => {
    expect(routeGasUnits({}, false)).toBe(NATIVE_TRANSFER_GAS);
    expect(routeGasUnits({}, true)).toBe(TOKEN_TRANSFER_GAS);
    expect(routeGasUnits({txRequest: {to: "0xrouter"}}, false)).toBe(CALL_GAS);
  });
});

describe("gas in USD", () => {
  it("multiplies units by gas price at the native price", () => {
    // 300k gas at 2 gwei, ETH $2,300 → $1.38
    expect(gasCostUsd(300_000n, 2_000_000_000n, 2300)).toBeCloseTo(1.38, 6);
  });

  it("counts 0 off EVM or when a price is missing, never null", () => {
    const q = {txRequest: {gasLimit: "300000"}};
    expect(gasPricer({evm: false, isToken: false}, 2_000_000_000n, 2300)(q)).toBe(0);
    expect(gasPricer({evm: true, isToken: false}, null, 2300)(q)).toBe(0);
    expect(gasPricer({evm: true, isToken: false}, 2_000_000_000n, undefined)(q)).toBe(0);
    expect(gasPricer({evm: true, isToken: false}, 2_000_000_000n, 2300)(q)).toBeCloseTo(1.38, 6);
  });
});

describe("the auction with gas and without the reliability hints (ROUTER_RANKING)", () => {
  // USDT → USDC on Ethereum, the case that put Uniswap over Fynd: Fynd guarantees more and burns less gas.
  const venue = (name: string, minDest: string, gasLimit: string, reliability: number): CrossChainProvider => ({
    name,
    supportsSameChain: true,
    enabled: () => true,
    supportsRoute: () => true,
    getQuote: async () => ({
      provider: name,
      intentId: `${name}:1`,
      depositAddress: "",
      depositMemo: null,
      txRequest: {to: "0xrouter", data: "0x", value: "0", chainId: 1, gasLimit, approvalAddress: "0xrouter"},
      sourceAmount: "3000000",
      destAmount: minDest,
      minDestAmount: minDest,
      feeUsd: 0,
      etaSeconds: 15,
      reliability,
      validUntilMs: Date.now() + 60_000,
    }),
    buildDeposit: async () => {
      throw new Error("not built");
    },
    trackIntent: async () => ({state: "pending"}),
  });
  const params = {sourceChain: "eip155:1", sourceToken: "USDT", destChain: "eip155:1", destToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", amountIn: "3000000", destAddress: "0xme", slippageBps: 30};
  const prices = {USDC: 1, USDT: 1, ETH: 2300};
  const best = async (gasWei: bigint | null) => {
    const gas = gasPricer({evm: true, isToken: true}, gasWei, prices.ETH);
    const router = new CrossChainRouter([venue("uniswap", "2987200", "377659", 0.98), venue("fynd", "2988000", "289489", 0.96)], {
      ...ROUTER_RANKING,
      valueUsd: usdValue(prices, {gasUsd: (q) => gas(q)}),
    });
    const set = await router.getQuotes(params);
    return set!.quotes.find((q) => q.tags.includes("best"))!.provider;
  };

  it("picks the better guarantee when gas is unknown — the reliability hint no longer decides", async () => {
    expect(await best(null)).toBe("fynd");
  });

  it("picks the route that is best after gas", async () => {
    expect(await best(1_000_000_000n)).toBe("fynd");
  });

  it("lets gas outweigh a better price on Ethereum", async () => {
    const router = (wei: bigint | null) =>
      new CrossChainRouter([venue("lifi", "2995000", "900000", 0.97), venue("fynd", "2988000", "289489", 0.96)], {
        ...ROUTER_RANKING,
        valueUsd: usdValue(prices, {gasUsd: (q) => gasPricer({evm: true, isToken: true}, wei, prices.ETH)(q)}),
      });
    const pick = async (wei: bigint | null) => (await router(wei).getQuotes(params))!.quotes.find((q) => q.tags.includes("best"))!.provider;
    expect(await pick(null)).toBe("lifi"); // +$0.007 on price
    expect(await pick(2_000_000_000n)).toBe("fynd"); // −$2.81 on gas at 2 gwei
  });
});

describe("the venue's own gas estimate (swap2-core 0.18.0, D54)", () => {
  // Fynd's limit is its gas_estimate × 1.3 + 80 000 (fynd 0.4.0 states the estimate itself).
  const fynd = {txRequest: {gasLimit: "289489", approvalAddress: "0x1644", to: "0x1644"}, gasEstimate: "161146", gasEstimateSource: "venue" as const};

  it("ranks on the stated estimate (+ the approval), keeps the limit as the bound", () => {
    expect(routeGasExpected(fynd, true)).toBe(161_146n + APPROVE_GAS);
    expect(routeGasExpected(fynd, false)).toBe(161_146n);
    expect(routeGasUnits(fynd, true)).toBe(289_489n + APPROVE_GAS);
  });

  it("charges a dry quote without a transaction its stated gas, not a flat call (KyberSwap)", () => {
    const kyber = {providerData: {approvalAddress: "0x6131"}, gasEstimate: "142000", gasEstimateSource: "venue"};
    expect(routeGasExpected(kyber, true)).toBe(142_000n + APPROVE_GAS);
    expect(routeGasUnits(kyber, true)).toBe(TOKEN_TRANSFER_GAS + APPROVE_GAS);
  });

  it("falls back to the bound when the estimate is absent, malformed, without its source, or zero", () => {
    for (const bad of [{}, {gasEstimate: "0x100", gasEstimateSource: "venue"}, {gasEstimate: "0123", gasEstimateSource: "venue"}, {gasEstimate: "150000"}, {gasEstimate: "0", gasEstimateSource: "model"}]) {
      const q = {txRequest: {gasLimit: "300000", to: "0xr"}, ...bad};
      expect(statedGas(q)).toBeNull();
      expect(routeGasExpected(q, false)).toBe(300_000n);
    }
  });

  it("holds the estimate to [21 000, 3 000 000], as the router does", () => {
    expect(statedGas({gasEstimate: "5000", gasEstimateSource: "model"})).toBe(21_000n);
    expect(statedGas({gasEstimate: "9000000", gasEstimateSource: "venue"})).toBe(3_000_000n);
  });

  it("a gasless order stays at its approval (CoW's \"0\")", () => {
    const cow = {gasless: true, providerData: {approvalAddress: "0xC92E", permit: "none"}, gasEstimate: "0", gasEstimateSource: "model"};
    expect(routeGasExpected(cow, true)).toBe(APPROVE_GAS);
  });

  it("prices both: the call is the expected cost, .bound the most it can cost", () => {
    const gas = gasPricer({evm: true, isToken: false}, 1_000_000_000n, 2000);
    expect(gas(fynd)).toBeCloseTo(0.322292, 6);
    expect(gas.bound(fynd)).toBeCloseTo(0.578978, 6);
  });

  it("a route row shows the estimate as \"gas ~$x\" and keeps the bound for the balance check", () => {
    const base = {provider: "fynd", sourceAmount: "1", destAmount: "1", minDestAmount: "1", etaSeconds: 15, feeUsd: 0, validUntilMs: 0, tags: [], relativeValue: 1, netValueUsd: null};
    const gas = gasPricer({evm: true, isToken: false}, 1_000_000_000n, 2000);
    const v = toRouteView({...base, ...fynd}, {chain: "eip155:1", isToken: false}, gas);
    expect(v.gasEstimated).toBe(true);
    expect(v.gasUsd).toBeCloseTo(0.322292, 6);
    expect(v.gasMaxUsd).toBeCloseTo(0.578978, 6);
    expect(gasBound(v.gasUsd!, v.gasEstimated)).toBe("gas ~$0.32");
    const bare = toRouteView({...base, txRequest: fynd.txRequest}, {chain: "eip155:1", isToken: false}, gas);
    expect(bare.gasEstimated).toBeUndefined();
    expect(bare).not.toHaveProperty("gasMaxUsd");
    expect(gasBound(bare.gasUsd!, bare.gasEstimated)).toBe("gas ≤ $0.58");
  });

  it("no longer loses a route to the other's padding: Fynd against a venue whose limit has none", async () => {
    // Fynd guarantees $0.01 more; its limit is 128 000 above the other's, its estimate 1 000 below.
    const quote = (name: string, minDest: string, gasLimit: string, gasEstimate?: string) => ({
      name,
      supportsSameChain: true,
      enabled: () => true,
      supportsRoute: () => true,
      getQuote: async () => ({
        provider: name,
        intentId: `${name}:1`,
        depositAddress: "",
        depositMemo: null,
        txRequest: {to: "0xrouter", data: "0x", value: "0", chainId: 1, gasLimit, approvalAddress: "0xrouter"},
        ...(gasEstimate ? {gasEstimate, gasEstimateSource: "venue" as const} : {}),
        sourceAmount: "3000000",
        destAmount: minDest,
        minDestAmount: minDest,
        feeUsd: 0,
        etaSeconds: 15,
        reliability: 0.9,
        validUntilMs: Date.now() + 60_000,
      }),
      buildDeposit: async () => {
        throw new Error("not built");
      },
      trackIntent: async () => ({state: "pending" as const}),
    });
    const params = {sourceChain: "eip155:1", sourceToken: "USDT", destChain: "eip155:1", destToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", amountIn: "3000000", destAddress: "0xme", slippageBps: 30};
    const prices = {USDC: 1, USDT: 1, ETH: 2300};
    const gas = gasPricer({evm: true, isToken: true}, 2_000_000_000n, prices.ETH);
    const pick = async (withEstimate: boolean) => {
      const router = new CrossChainRouter(
        [quote("fynd", "2988000", "289489", withEstimate ? "160000" : undefined), quote("other", "2978000", "161000", withEstimate ? "161000" : undefined)],
        {...ROUTER_RANKING, valueUsd: usdValue(prices, {gasUsd: (q) => gas(q)})},
      );
      return (await router.getQuotes(params))!.quotes.find((q) => q.tags.includes("best"))!.provider;
    };
    expect(await pick(false)).toBe("other");
    expect(await pick(true)).toBe("fynd");
  });
});
