// D70: the gate's own hold on a UniswapX Permit2 witness order and a 1inch Fusion order — the payloads built by the
// SDK packages themselves (uniswapXTypedData, fusionTypedData), held to the review; one field changed at a time is
// refused, and only the plan's own order is signed.
import {describe, expect, it} from "vitest";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {PERMIT2_ADDRESS} from "@anywalletkit/protocol-swap2-core/util";
import {fusionMakerTraits, fusionTypedData} from "@anywalletkit/protocol-swap2-1inch/fusion";
import {FUSION_SETTLEMENTS, buildFusionOrder} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {ONEINCH_CHAINS, ONEINCH_ROUTER_V6} from "@anywalletkit/protocol-swap2-1inch/router";
import {uniswapXTypedData, type V3DutchOrder} from "@anywalletkit/protocol-swap2-uniswapx/orders";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS} from "@anywalletkit/protocol-swap2-uniswapx/provider";
import type {ReviewedSwap} from "../../../src/contracts/execution";
import {checkPlan, checkPlanBrowser, createSwapGate, fusionProblem, planWrites, stableJson, uniswapXProblem} from "../../../src/execute/gate";
import {venueRule} from "../../../src/execute/pins";

const ME = "0x8ba1f109551bd432803012645ac136ddd64dba72";
const EVIL = "0x000000000000000000000000000000000000dead";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"; // Base
const WETH = "0x4200000000000000000000000000000000000006";
const ZERO = "0x0000000000000000000000000000000000000000";
const BASE = "eip155:8453";
const NOW = 1_800_000_000;
const NOW_MS = NOW * 1000;
const AMOUNT = 500_000_000n; // 500 USDC
const MIN = 150_000_000_000_000_000n; // 0.15 WETH

const review = (provider: string, over: Partial<ReviewedSwap> = {}): ReviewedSwap => ({
  provider,
  fromChain: BASE,
  fromContract: USDC,
  amountIn: AMOUNT,
  destChain: BASE,
  destToken: WETH,
  recipient: ME,
  refundAddress: ME,
  minOut: MIN,
  slippageBps: 50,
  approvalSpender: null,
  nativeFee: 0n,
  ...over,
});

const plan = (provider: string, typedData: string, spender: string, over: Partial<Swap2ExecutionPlan> = {}): Swap2ExecutionPlan =>
  ({
    provider,
    fromChain: BASE,
    destChain: BASE,
    destToken: WETH,
    recipient: ME,
    refundAddress: ME,
    sourceAmount: AMOUNT,
    destAmount: MIN + 1_000_000_000_000_000n,
    minDestAmount: MIN,
    feeUsd: 0,
    etaSeconds: 60,
    validUntilMs: NOW_MS + 60_000,
    approvals: [{token: USDC, spender, amount: AMOUNT}],
    source: {kind: "typed-order", typedData},
    ...over,
  }) as Swap2ExecutionPlan;

// ── UniswapX ──

const REACTOR = UNISWAPX_REACTORS[8453]!.Dutch_V3!;

function uxOrder(over: {reactor?: string; swapper?: string; amount?: bigint; recipient?: string; min?: bigint; token?: string; deadline?: bigint; cosigner?: string} = {}): string {
  const order: V3DutchOrder = {
    type: "Dutch_V3",
    info: {
      reactor: over.reactor ?? REACTOR,
      swapper: over.swapper ?? ME,
      nonce: 1993349638121948753n,
      deadline: over.deadline ?? BigInt(NOW + 300),
      additionalValidationContract: ZERO,
      additionalValidationData: "0x",
    },
    cosigner: over.cosigner ?? UNISWAPX_COSIGNERS[8453]!,
    startingBaseFee: 0n,
    input: {token: USDC, startAmount: over.amount ?? AMOUNT, curve: {relativeBlocks: 0n, relativeAmounts: []}, maxAmount: over.amount ?? AMOUNT, adjustmentPerGweiBaseFee: 0n},
    outputs: [
      {
        token: over.token ?? WETH,
        startAmount: (over.min ?? MIN) + 1_000_000_000_000_000n,
        curve: {relativeBlocks: 0n, relativeAmounts: []},
        recipient: over.recipient ?? ME,
        minAmount: over.min ?? MIN,
        adjustmentPerGweiBaseFee: 0n,
      },
    ],
    cosignerData: {decayStartBlock: 0n, exclusiveFiller: ZERO, exclusivityOverrideBps: 0n, inputAmount: 0n, outputAmounts: []},
    cosignature: "0x",
  };
  return JSON.stringify(uniswapXTypedData(order, 8453), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

describe("UniswapX (D70): a Permit2 witness order held to the review", () => {
  it("accepts the reviewed order with an approval to Permit2", () => {
    expect(uniswapXProblem(plan("uniswapx", uxOrder(), PERMIT2_ADDRESS), review("uniswapx"), NOW_MS)).toBeNull();
    expect(venueRule("uniswapx")).toEqual({kind: "uniswapx"});
  });

  it("D71: never a native-coin output on Arc (its coin counts 18 decimals natively, 6 as the ERC-20)", () => {
    const ARC = "eip155:5042";
    const r = review("uniswapx", {fromChain: ARC, destChain: ARC, fromContract: "0x3600000000000000000000000000000000000000", destToken: ZERO});
    expect(uniswapXProblem(plan("uniswapx", uxOrder(), PERMIT2_ADDRESS, {fromChain: ARC, destChain: ARC, destToken: ZERO}), r, NOW_MS)).toMatch(/native coin UniswapX doesn't pay/);
  });

  it.each([
    ["another reactor", {reactor: EVIL}, /contract the app doesn't trust|not the reviewed swap/],
    ["another swapper", {swapper: EVIL}, /not the reviewed swap/],
    ["another amount", {amount: AMOUNT + 1n}, /not the reviewed swap/],
    ["another recipient", {recipient: EVIL}, /not the reviewed swap/],
    ["a lower minimum", {min: MIN - 1n}, /not the reviewed swap/],
    ["another output token", {token: USDC}, /not the reviewed swap/],
    ["a deadline too far", {deadline: BigInt(NOW + 3_000)}, /not the reviewed swap/],
    ["another cosigner", {cosigner: EVIL}, /not the reviewed swap/],
  ] as const)("refuses %s", (_what, over, why) => {
    expect(uniswapXProblem(plan("uniswapx", uxOrder(over), PERMIT2_ADDRESS), review("uniswapx"), NOW_MS)).toMatch(why);
  });

  it("its Permit2 allowance may cover the account's other open orders (more than the input), never another amount below it", () => {
    const reviewedUx = review("uniswapx", {approvalSpender: PERMIT2_ADDRESS});
    const more = plan("uniswapx", uxOrder(), PERMIT2_ADDRESS, {approvals: [{token: USDC, spender: PERMIT2_ADDRESS, amount: AMOUNT * 3n}]});
    expect(checkPlan(more, reviewedUx)).toBeNull();
    const less = plan("uniswapx", uxOrder(), PERMIT2_ADDRESS, {approvals: [{token: USDC, spender: PERMIT2_ADDRESS, amount: AMOUNT - 1n}]});
    expect(checkPlan(less, reviewedUx)).toMatch(/another amount/);
  });

  it("refuses an approval to anything but Permit2, another network, and a native sale", () => {
    expect(uniswapXProblem(plan("uniswapx", uxOrder(), REACTOR), review("uniswapx"), NOW_MS)).toMatch(/approval for a contract/);
    expect(uniswapXProblem(plan("uniswapx", uxOrder(), PERMIT2_ADDRESS, {destChain: "eip155:1"}), review("uniswapx"), NOW_MS)).toMatch(/another network/);
    expect(uniswapXProblem(plan("uniswapx", uxOrder(), PERMIT2_ADDRESS), review("uniswapx", {fromContract: null}), NOW_MS)).toMatch(/native-coin sale/);
  });

  it("only UniswapX signs one: another venue's plan carrying it is refused", () => {
    const p = plan("cctp", uxOrder(), PERMIT2_ADDRESS);
    expect(checkPlanBrowser(p, review("cctp", {approvalSpender: PERMIT2_ADDRESS}), venueRule("cctp"))).toMatch(/UniswapX order from a venue that isn't UniswapX/);
    // Through checkPlanBrowser with its own rule, the reviewed order passes.
    expect(checkPlanBrowser(plan("uniswapx", uxOrder({deadline: BigInt(Math.floor(Date.now() / 1000) + 300)}), PERMIT2_ADDRESS), review("uniswapx", {approvalSpender: PERMIT2_ADDRESS}), venueRule("uniswapx"))).toBeNull();
  });

  it("arms the order alone: the wallet signs only the plan's own order, its approval restored (never 0) on a failure", () => {
    // The gate reads the signed order on the real clock (its deadline at most an hour away).
    const live = BigInt(Math.floor(Date.now() / 1000) + 300);
    const td = uxOrder({deadline: live});
    const {writes, revokes} = planWrites(plan("uniswapx", td, PERMIT2_ADDRESS), undefined, review("uniswapx"));
    expect(writes.map((w) => w.kind)).toEqual(["call", "permit2Order"]);
    expect(revokes).toEqual([{token: USDC, spender: PERMIT2_ADDRESS, lower: true}]);
    const gate = createSwapGate(BASE);
    gate.arm(writes, revokes);
    const other = JSON.parse(uxOrder({min: MIN + 1n, deadline: live})) as unknown;
    expect(gate.consume({chain: BASE, method: "signTypedData", raw: other})).toBe(false);
    const gate2 = createSwapGate(BASE);
    gate2.arm(writes, revokes);
    expect(gate2.consume({chain: BASE, method: "sendTransaction", raw: {to: USDC, data: (writes[0] as {data: string}).data, value: 0n}})).toBe(true);
    expect(gate2.consume({chain: BASE, method: "signTypedData", raw: JSON.parse(td) as unknown})).toBe(true);
  });
});

// ── 1inch Fusion ──

const ROUTER = ONEINCH_ROUTER_V6.toLowerCase();
const SETTLEMENT = FUSION_SETTLEMENTS[8453]![0]!;

/** The settlement always runs (post-interaction with an extension), as the module builds every order. */
const SETTLED = (1n << 251n) | (1n << 249n);

function fusion(
  over: {maker?: string; receiver?: string; makerAsset?: string; takerAsset?: string; making?: bigint; taking?: bigint; expiration?: bigint; router?: string; unwrap?: boolean; extraTraits?: bigint; traits?: bigint} = {},
): string {
  const td = fusionTypedData(8453, over.router ?? ROUTER, {
    salt: 123456789n,
    maker: over.maker ?? ME,
    receiver: over.receiver ?? ME,
    makerAsset: over.makerAsset ?? USDC,
    takerAsset: over.takerAsset ?? WETH,
    makingAmount: over.making ?? AMOUNT,
    takingAmount: over.taking ?? MIN,
    makerTraits:
      over.traits ??
      (fusionMakerTraits({expiration: over.expiration ?? BigInt(NOW + 200), allowPartialFills: false, allowMultipleFills: false, unwrapWeth: over.unwrap ?? false}) |
        SETTLED |
        (over.extraTraits ?? 0n)),
  });
  return JSON.stringify(td);
}

/** An order and its extension exactly as the module builds them from a quote (1inch's SDK `createFusionOrder`). */
function built(over: {unwrap?: boolean; fee?: boolean; chainId?: number; sell?: string; buy?: string; settlement?: string} = {}) {
  const chainId = over.chainId ?? 8453;
  const router = ONEINCH_CHAINS[chainId]!.router.toLowerCase();
  const preset = {
    auctionDuration: 180,
    startAuctionIn: 12,
    initialRateBump: 100_000,
    auctionStartAmount: (MIN + 2_000_000_000_000_000n).toString(),
    auctionEndAmount: MIN.toString(),
    points: [],
    allowPartialFills: false,
    allowMultipleFills: false,
    gasCost: {gasBumpEstimate: 0, gasPriceEstimate: "0"},
    exclusiveResolver: null,
  };
  const {order, extension} = buildFusionOrder({
    maker: ME,
    receiver: ME,
    makerAsset: over.sell ?? USDC,
    takerAsset: over.unwrap ? ONEINCH_CHAINS[chainId]!.wrappedNative : (over.buy ?? WETH),
    unwrapWeth: over.unwrap ?? false,
    makingAmount: AMOUNT,
    quote: {
      quoteId: "q-1",
      toTokenAmount: preset.auctionStartAmount,
      marketAmount: preset.auctionStartAmount,
      settlementAddress: over.settlement ?? FUSION_SETTLEMENTS[chainId]![0]!,
      whitelist: ["0x00000000000000000000000000000000000000a1"],
      presets: {fast: preset},
      recommended_preset: "fast",
      fee: {receiver: "0x00000000000000000000000000000000000000fe", bps: over.fee === false ? 0 : 30, whitelistDiscountPercent: 0},
    },
    preset,
    now: BigInt(NOW),
    saltBase: 7n,
    nonce: 0n,
  });
  return {typedData: JSON.stringify(fusionTypedData(chainId, router, order)), extension, order, router};
}

/** The plan the engine builds from the module's order: the typed data, and its extension beside it (swap2-core 0.21, D71). */
const carried = (typedData: string, orderExtension?: string): Partial<Swap2ExecutionPlan> => ({
  source: {kind: "typed-order", typedData, ...(orderExtension !== undefined ? {orderExtension} : {})},
});

describe("1inch Fusion (D70): a Limit Order Protocol order held to the review", () => {
  it("accepts the order the module built, with its own extension (who the settlement pays) on the plan, approved to the router", () => {
    const b = built();
    const r = review("oneinch_fusion", {minOut: b.order.takingAmount});
    expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, carried(b.typedData, b.extension)), r, NOW_MS)).toBeNull();
    expect(venueRule("oneinch_fusion")).toEqual({kind: "fusion"});
  });

  it("refuses a plan without the order's extension, or with one that isn't the order's own (the salt commits to it)", () => {
    const b = built();
    const other = built({fee: false});
    const r = review("oneinch_fusion", {minOut: b.order.takingAmount});
    expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, carried(b.typedData)), r, NOW_MS)).toMatch(/aren't known to this page/);
    expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, carried(b.typedData, "")), r, NOW_MS)).toMatch(/aren't known to this page/);
    expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, carried(b.typedData, other.extension)), r, NOW_MS)).toMatch(/not the reviewed swap/);
    expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, carried(b.typedData, "0x1234")), r, NOW_MS)).toMatch(/not the reviewed swap/);
    // Paid to someone else behind the settlement: the extension's receiver is held to the reviewed recipient.
    expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, carried(b.typedData, b.extension)), {...r, recipient: EVIL}, NOW_MS)).toMatch(
      /not the reviewed swap|pays someone else/,
    );
  });

  it("refuses the order's own extension beside a typed data that isn't that order (another salt, or paid directly)", () => {
    const b = built();
    const r = review("oneinch_fusion", {minOut: b.order.takingAmount});
    const tamper = (f: (m: Record<string, unknown>) => void) => {
      const td = JSON.parse(b.typedData) as {message: Record<string, unknown>};
      f(td.message);
      return JSON.stringify(td);
    };
    for (const td of [
      tamper((m) => (m.salt = (BigInt(m.salt as string) + 1n).toString())),
      tamper((m) => (m.receiver = ME)),
    ]) {
      expect(fusionProblem(plan("oneinch_fusion", td, ROUTER, carried(td, b.extension)), r, NOW_MS)).toMatch(/not the reviewed swap/);
    }
  });

  it.each([
    ["another router (domain)", {router: EVIL}, /contract the app doesn't trust/],
    ["another maker", {maker: EVIL}, /another account/],
    ["another token sold", {makerAsset: WETH}, /exactly the reviewed amount/],
    ["another amount", {making: AMOUNT + 1n}, /exactly the reviewed amount/],
    ["another token bought", {takerAsset: USDC}, /another token/],
    ["a lower minimum", {taking: MIN - 1n}, /below the minimum/],
    ["another receiver", {receiver: EVIL}, /pays someone else/],
    ["an expiry too far", {expiration: BigInt(NOW + 3_600)}, /open too long/],
    ["an expired order", {expiration: BigInt(NOW - 1)}, /open too long/],
  ] as const)("refuses %s", (_what, over, why) => {
    expect(fusionProblem(plan("oneinch_fusion", fusion(over), ROUTER), review("oneinch_fusion"), NOW_MS)).toMatch(why);
  });

  it("a native payout is the wrapped coin, unwrapped by the router (the unwrap bit set exactly then), to the recipient or via a settlement", () => {
    const native = review("oneinch_fusion", {destToken: ZERO});
    const wrapped = ONEINCH_CHAINS[8453]!.wrappedNative;
    for (const fee of [true, false]) {
      const b = built({unwrap: true, fee});
      expect(fusionProblem(plan("oneinch_fusion", b.typedData, ROUTER, {destToken: ZERO, ...carried(b.typedData, b.extension)}), {...native, minOut: b.order.takingAmount}, NOW_MS), `fee ${fee}`).toBeNull();
    }
    expect(fusionProblem(plan("oneinch_fusion", fusion({takerAsset: wrapped, receiver: SETTLEMENT}), ROUTER), native, NOW_MS)).toMatch(/doesn't pay the native coin/);
    expect(fusionProblem(plan("oneinch_fusion", fusion({unwrap: true}), ROUTER), review("oneinch_fusion"), NOW_MS)).toMatch(/unwraps a token/);
  });

  it("D71: an order on a new chain is held to that chain's pins (its own router and settlement on HyperEVM and Arc)", () => {
    const ARC = "eip155:5042";
    const ARC_USDC = "0x3600000000000000000000000000000000000000";
    const ARC_TOKEN = "0x00000000000000000000000000000000000000e1";
    const onArc = {fromChain: ARC, destChain: ARC};
    const arcReview = (over: Partial<ReviewedSwap> = {}) => review("oneinch_fusion", {fromChain: ARC, destChain: ARC, fromContract: ARC_USDC, destToken: ARC_TOKEN, ...over});
    const b = built({chainId: 5042, sell: ARC_USDC, buy: ARC_TOKEN});
    const p = (typedData: string, spender: string, over: Partial<Swap2ExecutionPlan> = {}) =>
      plan("oneinch_fusion", typedData, spender, {...onArc, destToken: ARC_TOKEN, approvals: [{token: ARC_USDC, spender, amount: AMOUNT}], ...over});
    expect(fusionProblem(p(b.typedData, b.router, carried(b.typedData, b.extension)), arcReview({minOut: b.order.takingAmount}), NOW_MS)).toBeNull();
    // The canonical router (Base's build) is no contract the app trusts on Arc, as spender or as the order's domain.
    expect(fusionProblem(p(b.typedData, ROUTER, carried(b.typedData, b.extension)), arcReview({minOut: b.order.takingAmount}), NOW_MS)).toMatch(/approval for a contract/);
    const base = built({sell: ARC_USDC, buy: ARC_TOKEN});
    expect(fusionProblem(p(base.typedData, b.router, carried(base.typedData, base.extension)), arcReview({minOut: base.order.takingAmount}), NOW_MS)).toMatch(/contract the app doesn't trust/);
    // A "native" payout on Arc would be WUSDC unwrapped into the 18-decimal gas coin: never, the catalog lists none.
    const native = built({chainId: 5042, sell: ARC_USDC, unwrap: true});
    expect(fusionProblem(p(native.typedData, native.router, {destToken: ZERO, ...carried(native.typedData, native.extension)}), arcReview({destToken: ZERO, minOut: native.order.takingAmount}), NOW_MS)).toMatch(
      /native coin this network's 1inch doesn't trade/,
    );
    // HyperEVM: its own router build (0x5281…) and the 0x6549… settlement; a native HYPE payout is WHYPE unwrapped.
    const HYPER = "eip155:999";
    const HYPER_USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";
    expect(FUSION_SETTLEMENTS[999]).toEqual(["0x65497E56Cf49c51f1c1d54dc9005a7b38B98B30F"]);
    const hype = built({chainId: 999, sell: HYPER_USDC, unwrap: true});
    expect(JSON.parse(hype.typedData).message.receiver.toLowerCase()).toBe(FUSION_SETTLEMENTS[999]![0]!.toLowerCase());
    const onHyper = (typedData: string, spender: string, ext: string) =>
      plan("oneinch_fusion", typedData, spender, {fromChain: HYPER, destChain: HYPER, destToken: ZERO, approvals: [{token: HYPER_USDC, spender, amount: AMOUNT}], ...carried(typedData, ext)});
    const hyperReview = review("oneinch_fusion", {fromChain: HYPER, destChain: HYPER, fromContract: HYPER_USDC, destToken: ZERO, minOut: hype.order.takingAmount});
    expect(hype.router).toBe(ONEINCH_CHAINS[999]!.router.toLowerCase());
    expect(fusionProblem(onHyper(hype.typedData, hype.router, hype.extension), hyperReview, NOW_MS)).toBeNull();
    // The canonical router is no contract on HyperEVM; Base's settlement (0x2Ad5…) isn't HyperEVM's.
    expect(fusionProblem(onHyper(hype.typedData, ROUTER, hype.extension), hyperReview, NOW_MS)).toMatch(/approval for a contract/);
    const viaBase = built({chainId: 999, sell: HYPER_USDC, unwrap: true, settlement: FUSION_SETTLEMENTS[8453]![0]!});
    expect(fusionProblem(onHyper(viaBase.typedData, hype.router, viaBase.extension), {...hyperReview, minOut: viaBase.order.takingAmount}, NOW_MS)).toMatch(/pays someone else/);
    // Avalanche: canonical router, its own wrapped coin for a native payout, which is allowed there.
    const AVAX = "eip155:43114";
    const avax = built({chainId: 43114, unwrap: true});
    expect(
      fusionProblem(
        plan("oneinch_fusion", avax.typedData, avax.router, {fromChain: AVAX, destChain: AVAX, destToken: ZERO, ...carried(avax.typedData, avax.extension)}),
        review("oneinch_fusion", {fromChain: AVAX, destChain: AVAX, destToken: ZERO, minOut: avax.order.takingAmount}),
        NOW_MS,
      ),
    ).toBeNull();
  });

  it("takes only the maker traits the module sets: the settlement always runs, no Permit2, pre-interaction or allowed sender", () => {
    const r = review("oneinch_fusion");
    const exp = BigInt(NOW + 200) << 80n;
    expect(fusionProblem(plan("oneinch_fusion", fusion({traits: exp}), ROUTER), r, NOW_MS)).toMatch(/doesn't run its settlement/);
    for (const extra of [1n << 248n, 1n << 252n, 1n << 250n, 1n]) {
      expect(fusionProblem(plan("oneinch_fusion", fusion({extraTraits: extra}), ROUTER), r, NOW_MS)).toMatch(/option the app doesn't take/);
    }
  });

  it("refuses an approval to anything but the router", () => {
    expect(fusionProblem(plan("oneinch_fusion", fusion(), PERMIT2_ADDRESS), review("oneinch_fusion"), NOW_MS)).toMatch(/approval for a contract/);
  });

  it("arms the whole payload: the wallet signs only the plan's own order", () => {
    const td = fusion();
    const {writes} = planWrites(plan("oneinch_fusion", td, ROUTER), undefined, review("oneinch_fusion"));
    expect(writes.map((w) => w.kind)).toEqual(["call", "fusionOrder"]);
    expect((writes[1] as {typedData: string}).typedData).toBe(stableJson(JSON.parse(td)));
  });
});
