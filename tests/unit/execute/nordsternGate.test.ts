// Nordstern (D72) in the in-page gate: the chain's pinned router as the one call target and spender, and the module's
// own reader of the packed IceCreamSwap() header held to the REVIEW (gate.ts nordsternProblem). The calldata is built
// here byte for byte in the router's layout and read back by the package's own decoder first, so a test that passes
// passes on the bytes the router would read.
import {describe, expect, it} from "vitest";
import {encodePacked} from "viem";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {NORDSTERN_CHAINS, NORDSTERN_NATIVE, NORDSTERN_SWAP_SELECTOR} from "@anywalletkit/protocol-swap2-nordstern/pins";
import {decodeNordsternHeader} from "@anywalletkit/protocol-swap2-nordstern/router";
import type {ReviewedSwap} from "../../../src/contracts/execution";
import {checkPlanBrowser, nordsternProblem} from "../../../src/execute/gate";
import {pinnedVenueOf, venueRule} from "../../../src/execute/pins";

const BASE = "eip155:8453";
const ROUTER = NORDSTERN_CHAINS[8453]!.router; // 0xC87D…fC3d, build A
const ETH_ROUTER = NORDSTERN_CHAINS[1]!.router; // 0xa929…4dd1, build B — another chain's router
const ME = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";
const EVIL = "0x000000000000000000000000000000000000dEaD";
const EXECUTOR = "0x5ab4d1d33b5e5e8b1f8a4b1c2b0e5ff2d7a0c3e1"; // named by the API per quote (not pinned)
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const AMOUNT = 100_000_000n; // 100 USDC
const MIN = 33_000_000_000_000_000n; // the plan's guarantee (≥ the reviewed minimum)
const REVIEWED_MIN = 32_900_000_000_000_000n;

interface Header {
  executor?: string;
  amountIn?: bigint;
  min?: bigint;
  firstReceiver?: string;
  recipient?: string;
  tokenIn?: string;
  tokenOut?: string;
  selector?: `0x${string}`;
}

/** IceCreamSwap() calldata in the router's packed layout: selector, id, executor, amounts, a skipped byte, four addresses, the program. */
function calldata(h: Header = {}, native = false): `0x${string}` {
  const packed = encodePacked(
    ["uint16", "address", "uint128", "uint128", "uint8", "address", "address", "address", "address"],
    [
      0x2a,
      (h.executor ?? EXECUTOR) as `0x${string}`,
      h.amountIn ?? AMOUNT,
      h.min ?? MIN,
      0x06,
      (h.firstReceiver ?? EXECUTOR) as `0x${string}`,
      (h.recipient ?? ME) as `0x${string}`,
      (h.tokenIn ?? (native ? NORDSTERN_NATIVE : USDC)) as `0x${string}`,
      (h.tokenOut ?? (native ? USDC : NORDSTERN_NATIVE)) as `0x${string}`,
    ],
  );
  return `${h.selector ?? NORDSTERN_SWAP_SELECTOR}${packed.slice(2)}c0ffee00112233` as `0x${string}`;
}

/** 100 USDC → ETH on Base, to ME, exact approval to the pinned router. */
const reviewed: ReviewedSwap = {
  provider: "nordstern",
  fromChain: BASE,
  fromContract: USDC,
  amountIn: AMOUNT,
  destChain: BASE,
  destToken: ZERO,
  recipient: ME,
  refundAddress: ME,
  minOut: REVIEWED_MIN,
  slippageBps: 50,
  approvalSpender: ROUTER,
  nativeFee: 0n,
};

const plan = (over: Partial<Swap2ExecutionPlan> = {}): Swap2ExecutionPlan => ({
  provider: "nordstern",
  fromChain: BASE,
  destChain: BASE,
  destToken: ZERO,
  recipient: ME,
  refundAddress: ME,
  sourceAmount: AMOUNT,
  destAmount: 33_100_000_000_000_000n,
  minDestAmount: MIN,
  feeUsd: 0,
  etaSeconds: 15,
  validUntilMs: 0,
  approvals: [{token: USDC, spender: ROUTER, amount: AMOUNT, chainId: 8453}],
  source: {kind: "call", to: ROUTER, data: calldata(), value: 0n, chainId: 8453},
  ...over,
});

/** The same swap the other way: 0.01 ETH → USDC, native in (value = input, first receiver the executor), no approval. */
const NATIVE_IN = 10_000_000_000_000_000n;
const reviewedNative: ReviewedSwap = {...reviewed, fromContract: null, amountIn: NATIVE_IN, destToken: USDC, minOut: 29_000_000n, approvalSpender: null};
const nativePlan = (over: Partial<Swap2ExecutionPlan> = {}, h: Header = {}): Swap2ExecutionPlan =>
  plan({
    sourceAmount: NATIVE_IN,
    destToken: USDC,
    minDestAmount: 29_500_000n,
    approvals: [],
    source: {kind: "call", to: ROUTER, data: calldata({amountIn: NATIVE_IN, min: 29_500_000n, ...h}, true), value: NATIVE_IN, chainId: 8453},
    ...over,
  });

const gate = (p: Swap2ExecutionPlan, r: ReviewedSwap = reviewed) => checkPlanBrowser(p, r, venueRule("nordstern"));
const withData = (h: Header, value = 0n) => plan({source: {kind: "call", to: ROUTER, data: calldata(h), value, chainId: 8453}});

describe("Nordstern in the gate (D72)", () => {
  it("the test's calldata is what the package's own decoder reads", () => {
    const h = decodeNordsternHeader(calldata());
    expect(h).toMatchObject({id: 0x2a, amountIn: AMOUNT, minAmountOut: MIN, recipient: ME, programBytes: 7});
    expect(h.executor.toLowerCase()).toBe(EXECUTOR.toLowerCase());
    expect(h.tokenIn).toBe(USDC);
    expect(h.tokenOut.toLowerCase()).toBe(NORDSTERN_NATIVE.toLowerCase());
  });

  it("its rule is the package's pins plus the module's header check", () => {
    const rule = venueRule("nordstern");
    expect(rule?.kind).toBe("pins");
    if (rule?.kind !== "pins") throw new Error("no pins");
    expect(rule.check).toBe(nordsternProblem);
    expect(rule.pins.callTargets(BASE)).toEqual([ROUTER]);
    expect(rule.pins.spenders(BASE)).toEqual([ROUTER]);
    expect(rule.pins.callTargets("eip155:1")).toEqual([ETH_ROUTER]);
    // Not served (Arc, zkSync): nothing to call or approve.
    expect(rule.pins.callTargets("eip155:5042")).toEqual([]);
    expect(rule.pins.spenders("eip155:324")).toEqual([]);
    // Robinhood Chain's router is Optimism's executor: never a call target on Optimism.
    expect(rule.pins.callTargets("eip155:10")).not.toContain(NORDSTERN_CHAINS[4663]!.router);
  });

  it("passes the pinned router: a token sale with its exact approval, and a native sale with none", () => {
    expect(gate(plan())).toBeNull();
    expect(gate(plan({approvals: []}))).toBeNull(); // the allowance already there (exactly the input)
    expect(gate(nativePlan(), reviewedNative)).toBeNull();
    // A re-quoted plan may guarantee more than the review, never less.
    expect(gate(plan({minDestAmount: MIN + 5n, source: {kind: "call", to: ROUTER, data: calldata({min: MIN + 5n}), value: 0n, chainId: 8453}}))).toBeNull();
  });

  it("refuses another router: a stranger, another chain's Nordstern router, or the review's spender as target elsewhere", () => {
    expect(gate(plan({source: {kind: "call", to: EVIL, data: calldata(), value: 0n, chainId: 8453}}))).toMatch(/contract the app doesn't trust/);
    expect(gate(plan({source: {kind: "call", to: ETH_ROUTER, data: calldata(), value: 0n, chainId: 8453}}))).toMatch(/contract the app doesn't trust/);
    // The header check alone holds the target too (the pins are a separate layer).
    expect(nordsternProblem(plan({source: {kind: "call", to: EVIL, data: calldata(), value: 0n, chainId: 8453}}), reviewed)).toMatch(/router-mismatch/);
  });

  it("refuses another spender, an approval for more than the input, or an approval on a native sale", () => {
    const evilSpender = {...reviewed, approvalSpender: EVIL};
    expect(gate(plan({approvals: [{token: USDC, spender: EVIL, amount: AMOUNT, chainId: 8453}]}), evilSpender)).toMatch(/contract the app doesn't trust/);
    expect(gate(plan({approvals: [{token: USDC, spender: EVIL, amount: AMOUNT, chainId: 8453}]}))).toMatch(/spender you didn't review/);
    expect(gate(plan({approvals: [{token: USDC, spender: ROUTER, amount: 2n ** 256n - 1n, chainId: 8453}]}))).toMatch(/another amount/);
    expect(gate(plan({approvals: [{token: USDC, spender: ROUTER, amount: AMOUNT + 1n, chainId: 8453}]}))).toMatch(/another amount/);
    expect(nordsternProblem(nativePlan({approvals: [{token: USDC, spender: ROUTER, amount: NATIVE_IN, chainId: 8453}]}), reviewedNative)).toMatch(/native-coin sale/);
  });

  it("refuses a header that pays someone else, spends another amount or buys another token", () => {
    expect(gate(withData({recipient: EVIL}))).toMatch(/not the reviewed one.*\[recipient\]/);
    expect(gate(withData({amountIn: AMOUNT + 1n}))).toMatch(/\[amount-in\]/);
    expect(gate(withData({amountIn: AMOUNT - 1n}))).toMatch(/\[amount-in\]/);
    expect(gate(withData({tokenIn: WETH}))).toMatch(/\[token-in\]/);
    expect(gate(withData({tokenOut: WETH}))).toMatch(/\[token-out\]/);
    // The executor may not be the recipient, the router or a token of the swap.
    expect(gate(withData({executor: ME}))).toMatch(/\[recipient-is-executor\]/);
    expect(gate(withData({executor: ROUTER}))).toMatch(/\[executor-alias\]/);
    expect(gate(withData({executor: USDC}))).toMatch(/\[executor-alias\]/);
  });

  it("refuses a guarantee under the reviewed minimum, or one that isn't the plan's own", () => {
    // The plan says MIN; the header guarantees less than the review.
    expect(gate(withData({min: REVIEWED_MIN - 1n}))).toMatch(/\[minimum-(slippage|floor)\]/);
    // The header's minimum must be exactly the plan's (what the engine checked and the review compared).
    expect(gate(withData({min: MIN + 1n}))).toMatch(/\[minimum-mismatch\]/);
    expect(gate(withData({min: 0n}))).toMatch(/\[minimum-zero\]/);
  });

  it("refuses a native value on a token sale, a wrong value or first receiver on a native one", () => {
    expect(gate(withData({}, 1n))).toMatch(/sends more than you reviewed/);
    expect(nordsternProblem(withData({}, 1n), reviewed)).toMatch(/\[token-value\]/);
    const short = nativePlan();
    expect(gate({...short, source: {...short.source, value: NATIVE_IN - 1n} as Swap2ExecutionPlan["source"]}, reviewedNative)).toMatch(/\[native-value\]/);
    expect(gate(nativePlan({}, {firstReceiver: EVIL}), reviewedNative)).toMatch(/\[native-receiver\]/);
  });

  it("refuses another selector, malformed or oversized calldata, and anything but a call", () => {
    expect(gate(withData({selector: "0xdeadbeef"}))).toMatch(/\[selector\]/);
    expect(gate(plan({source: {kind: "call", to: ROUTER, data: "0x3f0bde25", value: 0n, chainId: 8453}}))).toMatch(/\[calldata-length\]/);
    expect(gate(plan({source: {kind: "call", to: ROUTER, data: `${calldata()}${"00".repeat(70_000)}`, value: 0n, chainId: 8453}}))).toMatch(/\[calldata-length\]/);
    expect(gate(plan({source: {kind: "call", to: ROUTER, value: 0n, chainId: 8453}}))).toMatch(/plain transfer/);
    expect(nordsternProblem(plan({source: {kind: "typed-order", typedData: "{}"}}), reviewed)).toMatch(/never makes/);
    expect(nordsternProblem(plan({permits: [{token: USDC, spender: ROUTER, amount: AMOUNT, deadline: 1}] as never}), reviewed)).toMatch(/signature Nordstern never asks for/);
  });

  it("refuses a network it has no router on, and another network for the output", () => {
    const arc = {...reviewed, fromChain: "eip155:5042", destChain: "eip155:5042"};
    expect(nordsternProblem(plan({fromChain: "eip155:5042", destChain: "eip155:5042"}), arc)).toMatch(/network the app doesn't take one on/);
    expect(nordsternProblem(plan({destChain: "eip155:1"}), {...reviewed, destChain: "eip155:1"})).toMatch(/another network/);
    // A transaction for another chain id than the plan's network.
    expect(gate(plan({source: {kind: "call", to: ROUTER, data: calldata(), value: 0n, chainId: 1}}))).toMatch(/another network/);
  });

  it("Celo's native coin is never a Nordstern swap (the catalog lists CELO as its ERC-20)", () => {
    const celo = NORDSTERN_CHAINS[42220]!.router;
    const r = {...reviewedNative, fromChain: "eip155:42220", destChain: "eip155:42220"};
    const p = nativePlan({fromChain: "eip155:42220", destChain: "eip155:42220", source: {kind: "call", to: celo, data: calldata({amountIn: NATIVE_IN, min: 29_500_000n}, true), value: NATIVE_IN, chainId: 42220}});
    expect(checkPlanBrowser(p, r, venueRule("nordstern"))).toMatch(/\[native-unsupported\]/);
  });

  it("the Approvals section names an allowance on a pinned router as Nordstern's, only on its own chain", () => {
    expect(pinnedVenueOf("eip155:42161", NORDSTERN_CHAINS[42161]!.router)).toBe("nordstern");
    expect(pinnedVenueOf("eip155:4663", NORDSTERN_CHAINS[4663]!.router)).toBe("nordstern");
    // The same address is Optimism's executor, not its router.
    expect(pinnedVenueOf("eip155:10", NORDSTERN_CHAINS[4663]!.router)).toBeNull();
  });
});
