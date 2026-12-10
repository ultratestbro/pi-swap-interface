import {describe, expect, it, vi} from "vitest";
import type {CrossChainProvider, Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config/defaults";
import type {QuoteRequest, RouteSnapshot, RoutesRequest} from "../../../src/contracts/routes";
import {reportRefused} from "../../../src/activity/counter";
import {LAZY_WAIT_MS, createQuoteEngine, eligibleProviders, quoteParams} from "../../../src/swap/engine";
import {lazyLoads, lazyOmniston} from "../../../src/swap/omnistonLazy";
import type {ProviderStores} from "../../../src/swap/stores";
import {ME, USDC_BASE, USDC_ETH, USDT_ETH, request, venue} from "./fixtures";

// The swap statistics' report of a refusal, watched (D41): its own rules are reports.test.ts's.
vi.mock("../../../src/activity/counter", async (original) => ({...(await original<typeof import("../../../src/activity/counter")>()), reportRefused: vi.fn()}));

// The Omniston chunk is a stand-in that routes between EVM networks and refuses (no network): these tests check the
// first round around its lazy load, not the SDK.
vi.mock("../../../src/swap/omniston", () => ({
  buildOmniston: (): CrossChainProvider => ({
    name: "omniston",
    supportsSameChain: true,
    enabled: () => true,
    supportsRoute: (from, to) => from.chain !== to.chain,
    getQuote: async (params) => {
      params.onRefusal?.("omniston: no resolver quoted this route/amount");
      return null;
    },
    buildDeposit: async () => {
      throw new Error("not built in tests");
    },
    trackIntent: async () => ({state: "pending"}),
  }),
}));

/** Provider stores whose IndexedDB opens when `ready` resolves. */
const storesReady = (ready: Promise<boolean>): ProviderStores => ({
  ready: () => ready,
  relayCleared: {has: async () => false, add: async () => {}},
  omnistonQuotes: {save: async () => {}, load: async () => undefined, clear: async () => {}, claim: async () => true},
  omnistonSecrets: {save: async () => {}, load: async () => undefined, clear: async () => {}},
});

const engineOver = (providers: CrossChainProvider[], gasWei: bigint | null = null) =>
  createQuoteEngine({providers: () => providers, gasPrice: async () => gasWei});

const live = (over: Partial<QuoteRequest> = {}): RoutesRequest => ({mode: "live", req: request(over)});

const collect = () => {
  const updates: RouteSnapshot[] = [];
  return {updates, onUpdate: (s: RouteSnapshot) => void updates.push(s)};
};

describe("quoteParams", () => {
  it("uses the request's explicit addresses, never to.owner", () => {
    const p = quoteParams(request({recipient: "0x1111111111111111111111111111111111111111", to: {...USDC_BASE, owner: null}}));
    expect(p).toEqual({
      sourceChain: "eip155:42161",
      sourceToken: "USDC",
      destChain: "eip155:8453",
      destToken: USDC_BASE.contract,
      amountIn: "5000000",
      slippageBps: 30,
      destAddress: "0x1111111111111111111111111111111111111111",
      refundAddress: ME,
      dry: true,
    });
  });
  it("refuses to quote without both addresses (no placeholder ever reaches a venue)", () => {
    expect(() => quoteParams(request({recipient: ""}))).toThrow(/recipient and a refund address/);
    expect(() => quoteParams(request({refundAddress: "  "}))).toThrow(/recipient and a refund address/);
  });
});

describe("eligibleProviders (the router's own predicate)", () => {
  const params = {sourceChain: "eip155:1", sourceToken: "USDT", destChain: "eip155:1", destToken: USDC_ETH.contract!};
  it("same-chain keeps only supportsSameChain venues; disabled / unsupported / throwing ones are out", () => {
    const throwing = {...venue("boom"), supportsRoute: () => {
      throw new Error("x");
    }};
    const list = [venue("bridge"), venue("dex", {sameChain: true}), venue("off", {sameChain: true, enabled: false}), venue("no", {sameChain: true, supports: false}), throwing];
    expect(eligibleProviders(list, params)).toEqual(["dex"]);
    expect(eligibleProviders(list, {...params, destChain: "eip155:8453"})).toEqual(["bridge", "dex"]);
  });
});

describe("quoteRoutes", () => {
  it("reports a check's refusal to the swap statistics, never a request for another amount or setting, nor a preview's", async () => {
    vi.mocked(reportRefused).mockClear();
    const providers = () => [
      venue("thorchain", {refuse: "thorchain: amount has more precision than THORChain's 8 decimals — round it to 8 decimals", refuseReason: "policy_refused", delayMs: 5}),
      venue("chainflip", {refuse: "chainflip: the deposit channel's memo does not match", refuseReason: "policy_refused", delayMs: 5}),
    ];
    await engineOver(providers()).quoteRoutes(live(), () => {});
    expect(vi.mocked(reportRefused).mock.calls).toEqual([
      [{venue: "chainflip", fromChain: "eip155:42161", toChain: "eip155:8453", kind: "gate", code: "policy_refused:memo", once: true}],
    ]);
    vi.mocked(reportRefused).mockClear();
    const {amountIn, slippageBps, from, to} = request();
    await engineOver(providers()).quoteRoutes({mode: "preview", req: {preview: true, from, to, amountIn, slippageBps, toOther: false}}, () => {});
    expect(reportRefused).not.toHaveBeenCalled();
  });
  it("first update: every asked venue pending; then each venue leaves pending as it settles", async () => {
    const providers = [venue("fast", {min: "4990000", delayMs: 30, eta: 2}), venue("slow", {min: "4999000", delayMs: 80, eta: 45}), venue("nope", {refuse: "pair is not available", delayMs: 5}), venue("skip", {supports: false})];
    const {updates, onUpdate} = collect();
    const final = await engineOver(providers).quoteRoutes(live(), onUpdate);

    // `venues` = every enabled venue, asked or not: the route list's "Not for this pair" group is venues − asked.
    expect(updates[0]).toEqual({mode: "live", routes: [], pending: ["fast", "slow", "nope"], rejections: [], asked: ["fast", "slow", "nope"], venues: ["fast", "slow", "nope", "skip"]});
    // The refusal shows before any quote: per-venue pending/refused state, not only on the router's accepted updates.
    expect(updates[1]).toMatchObject({routes: [], pending: ["fast", "slow"], rejections: [{provider: "nope", reason: "Not quoting this pair right now", category: "pair"}]});
    expect(updates[2]!.routes.map((r) => r.provider)).toEqual(["fast"]);
    expect(updates[2]!.pending).toEqual(["slow"]);
    expect(final).not.toBeNull();
    expect(final!.pending).toEqual([]);
    expect(final!.asked).toEqual(["fast", "slow", "nope"]);
    expect(final!.routes.map((r) => r.provider)).toEqual(["slow", "fast"]);
    expect(final!.routes[0]).toMatchObject({tags: ["best"], execution: "calldata", trust: "provider-api", minDestAmount: 4_999_000n});
    expect(final!.rejections).toEqual([
      {provider: "nope", reason: "Not quoting this pair right now", category: "pair", detail: "It isn't offering this pair at the moment.", raw: "pair is not available"},
    ]);
    expect(final!.venues).toEqual(["fast", "slow", "nope", "skip"]);
  });

  it("a venue that throws is a refusal in the user's words, not a crash", async () => {
    const providers = [venue("ok", {min: "1", delayMs: 5}), venue("err", {error: "TypeError: Failed to fetch", delayMs: 5})];
    const final = await engineOver(providers).quoteRoutes(live(), () => {});
    expect(final!.routes.map((r) => r.provider)).toEqual(["ok"]);
    expect(final!.rejections).toEqual([
      {
        provider: "err",
        reason: "Couldn't reach it — tap refresh",
        category: "unreachable",
        detail: "Your browser couldn't connect to it — an ad blocker, VPN or network filter can cause this.",
        raw: "TypeError: Failed to fetch",
      },
    ]);
  });

  it("a throwing observer doesn't break the round", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const final = await engineOver([venue("a", {min: "1", delayMs: 5}), venue("b", {refuse: "no liquidity"})]).quoteRoutes(live(), () => {
      throw new Error("screen bug");
    });
    expect(final!.routes.map((r) => r.provider)).toEqual(["a"]);
    warn.mockRestore();
  });

  it("nobody serves the pair: an empty snapshot, no updates", async () => {
    const {updates, onUpdate} = collect();
    expect(await engineOver([venue("x", {supports: false}), venue("off", {enabled: false})]).quoteRoutes(live(), onUpdate)).toEqual({
      mode: "live",
      routes: [],
      pending: [],
      rejections: [],
      asked: [],
      venues: ["x"],
    });
    expect(updates).toEqual([]);
  });

  it("everyone refuses: no routes, the reasons, nothing pending", async () => {
    const final = await engineOver([venue("a", {refuse: "no liquidity"}), venue("b", {refuse: "returned no quote"})]).quoteRoutes(live(), () => {});
    expect(final).toMatchObject({
      routes: [],
      pending: [],
      rejections: [
        {provider: "a", reason: "Not enough liquidity right now", category: "unavailable", raw: "no liquidity"},
        {provider: "b", reason: "No quote right now", category: "other", raw: "returned no quote"},
      ],
      asked: ["a", "b"],
      venues: ["a", "b"],
    });
  });

  it("a venue's reason (swap2-core 0.12.0) reaches its row through the round: a text no rule knows reads by it", async () => {
    const final = await engineOver([venue("a", {refuse: "an odd new text 4242", refuseReason: "insufficient_liquidity"}), venue("b", {refuse: "an odd new text 4242"})]).quoteRoutes(live(), () => {});
    expect(final?.rejections.map((r) => [r.provider, r.reason, r.category])).toEqual([
      ["a", "Too large for its pools — try less", "amount"],
      ["b", "No quote right now", "other"],
    ]);
  });

  it("a newer round supersedes the older one: null, its requests aborted, no late updates", async () => {
    const slow = venue("v", {min: "1", delayMs: 60});
    const engine = engineOver([slow]);
    const first = collect();
    const p1 = engine.quoteRoutes(live(), first.onUpdate);
    await new Promise((r) => setTimeout(r, 5));
    const p2 = engine.quoteRoutes(live({amountIn: 6_000_000n}), () => {});
    expect(await p1).toBeNull();
    expect(slow.signals[0]!.aborted).toBe(true);
    const seen = first.updates.length;
    expect((await p2)!.routes).toHaveLength(1);
    expect(first.updates.length).toBe(seen);
  });

  it("the caller's signal cancels a round, even over a venue that ignores it", async () => {
    const hung = venue("hung", {hang: true});
    const ctl = new AbortController();
    const p = engineOver([hung, venue("ok", {min: "1", delayMs: 500})]).quoteRoutes(live(), () => {}, undefined, ctl.signal);
    await new Promise((r) => setTimeout(r, 10));
    ctl.abort();
    expect(await p).toBeNull();
    expect(hung.signals[0]!.aborted).toBe(true);
  });

  it("with a signal, two callers don't supersede each other", async () => {
    const engine = engineOver([venue("v", {min: "1", delayMs: 20})]);
    const [a, b] = await Promise.all([
      engine.quoteRoutes(live(), () => {}, undefined, new AbortController().signal),
      engine.quoteRoutes(live(), () => {}, undefined, new AbortController().signal),
    ]);
    expect(a!.routes).toHaveLength(1);
    expect(b!.routes).toHaveLength(1);
  });

  it("ranks after source gas: on Ethereum a dearer route can lose to a cheaper one", async () => {
    // USDT → USDC on Ethereum (mobile gas.test.ts): +$0.007 on price vs −$2.81 on gas at 2 gwei.
    const providers = [venue("pricey", {min: "2995000", gasLimit: "900000", spender: "0x00000000000000000000000000000000000000aa", sameChain: true}), venue("lean", {min: "2988000", gasLimit: "289489", spender: "0x00000000000000000000000000000000000000aa", sameChain: true})];
    const req = request({from: USDT_ETH, to: USDC_ETH, amountIn: 3_000_000n});
    const prices = {USDC: 1, USDT: 1, ETH: 2300};
    const noGas = await engineOver(providers, null).quoteRoutes({mode: "live", req}, () => {}, prices);
    expect(noGas!.routes[0]!.provider).toBe("pricey");
    const gas = await engineOver(providers, 2_000_000_000n).quoteRoutes({mode: "live", req}, () => {}, prices);
    expect(gas!.routes[0]!.provider).toBe("lean");
    expect(gas!.routes[0]!.gasUsd).toBeGreaterThan(1);
    expect(gas!.routes[0]!.approvalSpender).toBe("0x00000000000000000000000000000000000000aa");
  });

  it("a 0 s ETA (LI.FI same-chain) ranks like a one-transaction swap, never as an instant 'Fastest' next to a '—'", async () => {
    const same = {from: USDT_ETH, to: USDC_ETH, amountIn: 3_000_000n};
    const providers = [venue("uniswap", {min: "2990000", eta: 15, sameChain: true}), venue("lifi", {min: "2990000", eta: 0, sameChain: true})];
    const snap = await engineOver(providers).quoteRoutes(live(same), () => {}, {USDC: 1, USDT: 1, ETH: 2300});
    const lifi = snap!.routes.find((r) => r.provider === "lifi")!;
    expect(lifi.etaSeconds).toBe(15);
    expect(lifi.tags).not.toContain("fastest");
    // Cross-chain: an unknown ETA ranks slow and still shows as unknown.
    const cross = await engineOver([venue("a", {min: "4990000", eta: 120}), venue("b", {min: "4990000", eta: 0})]).quoteRoutes(live(), () => {}, {USDC: 1, ETH: 2300});
    const b = cross!.routes.find((r) => r.provider === "b")!;
    expect(b.etaSeconds).toBe(0);
    expect(b.tags).not.toContain("fastest");
    expect(cross!.routes.find((r) => r.provider === "a")!.tags).toContain("fastest");
  });

  it("a route that loses most of the swap to thin pools is its venue's refusal, never a route (D50)", async () => {
    const same = {from: USDT_ETH, to: USDC_ETH, amountIn: 3_000_000n};
    // Monad, 2026-11-26: Uniswap v3's quoter probe measured 99.82% for 62 000 MON → AUSD.
    const thin = venue("uniswap", {min: "5000", sameChain: true});
    const quote = thin.getQuote.bind(thin);
    thin.getQuote = async (p, sig) => {
      const q = await quote(p, sig);
      return q ? {...q, providerData: {priceImpactBps: "9982"}} : q;
    };
    const providers = [thin, venue("lifi", {min: "2990000", sameChain: true})];
    for (const prices of [undefined, {USDC: 1, USDT: 1, ETH: 2300}]) {
      const snap = await engineOver(providers).quoteRoutes(live(same), () => {}, prices);
      expect(snap!.routes.map((r) => r.provider)).toEqual(["lifi"]);
      expect(snap!.rejections).toEqual([expect.objectContaining({provider: "uniswap", category: "amount", reason: "Loses 99.8% to price impact"})]);
    }
  });

  it("a left-out route's Best and Fastest go to the kept routes by the router's rules, never to none (2026-12-10)", async () => {
    const same = {from: USDT_ETH, to: USDC_ETH, amountIn: 3_000_000n};
    // USDC → NVDAc on Base: KyberSwap's quote said 6.5% price impact (a wrong USD price) and left with Best and Fastest.
    const kyber = venue("kyberswap", {min: "2995000", eta: 10, sameChain: true});
    const quote = kyber.getQuote.bind(kyber);
    kyber.getQuote = async (p, sig) => {
      const q = await quote(p, sig);
      return q ? {...q, providerData: {priceImpactBps: "656"}} : q;
    };
    const providers = [kyber, venue("cow", {min: "2994000", eta: 60, sameChain: true}), venue("fynd", {min: "2990000", eta: 30, sameChain: true})];
    for (const prices of [undefined, {USDC: 1, USDT: 1, ETH: 2300}]) {
      const snap = await engineOver(providers).quoteRoutes(live(same), () => {}, prices);
      expect(snap!.routes.map((r) => [r.provider, r.tags])).toEqual([
        ["cow", ["best"]],
        ["fynd", ["fastest"]],
      ]);
    }
    // A left-out route without a tag leaves the router's tags where they were.
    const plain = [venue("cow", {min: "2994000", eta: 60, sameChain: true}), venue("uniswap", {min: "2000000", eta: 90, sameChain: true}), venue("fynd", {min: "2990000", eta: 30, sameChain: true})];
    const thin = plain[1]!;
    const q2 = thin.getQuote.bind(thin);
    thin.getQuote = async (p, sig) => {
      const q = await q2(p, sig);
      return q ? {...q, providerData: {priceImpactBps: "3300"}} : q;
    };
    const kept = await engineOver(plain).quoteRoutes(live(same), () => {});
    expect(kept!.routes.map((r) => [r.provider, r.tags])).toEqual([
      ["cow", ["best"]],
      ["fynd", ["fastest"]],
    ]);
  });

  it("priced: a route 5% or more under what is paid AND under another route is left out; with no better route it stays", async () => {
    const same = {from: USDT_ETH, to: USDC_ETH, amountIn: 3_000_000n};
    const prices = {USDC: 1, USDT: 1, ETH: 2300};
    const worse = await engineOver([venue("thin", {min: "1500000", sameChain: true}), venue("deep", {min: "2990000", sameChain: true})]).quoteRoutes(live(same), () => {}, prices);
    expect(worse!.routes.map((r) => r.provider)).toEqual(["deep"]);
    expect(worse!.rejections).toEqual([expect.objectContaining({provider: "thin", reason: "Loses 50.0% to price impact"})]);
    // A small swap whose every route loses over 5% (fees) keeps them all; so does a round without prices.
    const all = [venue("a", {min: "2700000", sameChain: true}), venue("b", {min: "2650000", sameChain: true})];
    expect((await engineOver(all).quoteRoutes(live(same), () => {}, prices))!.routes).toHaveLength(2);
    const unpriced = [venue("thin", {min: "1500000", sameChain: true}), venue("deep", {min: "2990000", sameChain: true})];
    expect((await engineOver(unpriced).quoteRoutes(live(same), () => {}))!.routes).toHaveLength(2);
  });

  it("an order venue quoting 1% or more above every other route is its refusal, never a route (D63)", async () => {
    const same = {from: USDT_ETH, to: USDC_ETH, amountIn: 2_400_000n};
    // 2026-11-30: CoW's orderbook quoted 2.4 DAI → 2.436 USDC while the rest paid ≈ 2.40; the orders hung unfilled.
    const above = await engineOver([venue("cow", {min: "2436101", sameChain: true}), venue("zeroex", {min: "2398000", sameChain: true}), venue("kyberswap", {min: "2397000", sameChain: true})]).quoteRoutes(live(same), () => {});
    expect(above!.routes.map((r) => r.provider).sort()).toEqual(["kyberswap", "zeroex"]);
    expect(above!.rejections).toEqual([expect.objectContaining({provider: "cow", category: "amount", reason: "Quotes 1.6% above the market"})]);
    // Under 1% ahead it is a better route like any other; alone, there is nothing to measure it against.
    const ahead = await engineOver([venue("cow", {min: "2415000", sameChain: true}), venue("zeroex", {min: "2398000", sameChain: true})]).quoteRoutes(live(same), () => {});
    expect(ahead!.routes.map((r) => r.provider)).toContain("cow");
    const alone = await engineOver([venue("cow", {min: "2436101", sameChain: true})]).quoteRoutes(live(same), () => {});
    expect(alone!.routes.map((r) => r.provider)).toEqual(["cow"]);
    // Only an order venue: a swap venue paying more is simply the best route.
    const swap = await engineOver([venue("fynd", {min: "2436101", sameChain: true}), venue("zeroex", {min: "2398000", sameChain: true})]).quoteRoutes(live(same), () => {});
    expect(swap!.routes.map((r) => r.provider)).toContain("fynd");
  });

  it("runs on the shared instances and never closes them", async () => {
    const v = venue("v", {min: "1"});
    const engine = engineOver([v]);
    await engine.quoteRoutes(live(), () => {});
    await engine.requoteRoute(request(), {provider: "v"});
    expect(v.quotes).toBe(2);
    expect(v.closed).toBe(0);
  });
});

describe("a provider still loading (Omniston's lazy chunk)", () => {
  const withOmniston = (omniston: CrossChainProvider) =>
    createQuoteEngine({providers: () => [venue("bridge", {min: "4990000"}), omniston], gasPrice: async () => null, loading: lazyLoads});

  it("the page's first round waits for the chunk: Omniston is asked and counted, never 'not for this pair'", async () => {
    const omniston = lazyOmniston(DEFAULT_RUNTIME_CONFIG, storesReady(new Promise((r) => setTimeout(() => r(true), 30))), {});
    expect(omniston.enabled()).toBe(false);
    const {updates, onUpdate} = collect();
    const final = await withOmniston(omniston).quoteRoutes(live(), onUpdate);
    expect(updates[0]).toMatchObject({pending: ["bridge", "omniston"], asked: ["bridge", "omniston"], venues: ["bridge", "omniston"]});
    expect(final!.rejections).toMatchObject([{provider: "omniston", category: "pair"}]);
    // Loaded: the next rounds have nothing to wait for.
    expect(lazyLoads([omniston])).toBeNull();
  });

  it("still loading after LAZY_WAIT_MS: the round goes on without it, and it isn't counted either", async () => {
    vi.useFakeTimers();
    try {
      const omniston = lazyOmniston(DEFAULT_RUNTIME_CONFIG, storesReady(new Promise(() => {})), {});
      const {updates, onUpdate} = collect();
      const round = withOmniston(omniston).quoteRoutes(live(), onUpdate);
      await vi.advanceTimersByTimeAsync(LAZY_WAIT_MS - 1);
      expect(updates).toEqual([]);
      await vi.advanceTimersByTimeAsync(10);
      const final = await round;
      expect(updates[0]).toMatchObject({asked: ["bridge"], venues: ["bridge"]});
      expect(final!.routes.map((r) => r.provider)).toEqual(["bridge"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a round cancelled while it waits ends at once, asking nobody", async () => {
    const bridge = venue("bridge", {min: "4990000"});
    const omniston = lazyOmniston(DEFAULT_RUNTIME_CONFIG, storesReady(new Promise(() => {})), {});
    const engine = createQuoteEngine({providers: () => [bridge, omniston], gasPrice: async () => null, loading: lazyLoads});
    const c = new AbortController();
    const round = engine.quoteRoutes(live(), () => {}, undefined, c.signal);
    c.abort();
    expect(await round).toBeNull();
    expect(bridge.quotes).toBe(0);
  });
});

describe("requoteRoute", () => {
  it("returns the fresh route, untagged (one route)", async () => {
    const res = await engineOver([venue("cctp", {min: "4999230", eta: 45})]).requoteRoute(request(), {provider: "cctp"});
    expect(res.reason).toBeNull();
    expect(res.route).toMatchObject({provider: "cctp", minDestAmount: 4_999_230n, tags: [], trust: "contracts", execution: "calldata"});
  });
  it("a venue that no longer routes it: no route, its reason", async () => {
    const res = await engineOver([venue("near_intents", {refuse: "1Click 400: minimum swap amount is $10 [dry=true a->b amount=1]"})]).requoteRoute(request(), {provider: "near_intents"});
    expect(res).toEqual({route: null, reason: "Minimum $10 right now"});
  });
  it("a venue that no longer routes it, for a reason only its classification names", async () => {
    const res = await engineOver([venue("near_intents", {refuse: "an odd new text 4242", refuseReason: "chain_halted"})]).requoteRoute(request(), {provider: "near_intents"});
    expect(res).toEqual({route: null, reason: "Paused on this network for now"});
  });
  it("a fresh quote that now loses most of the swap to thin pools: no route, that reason (D50)", async () => {
    const thin = venue("uniswap", {min: "5000", sameChain: true});
    const quote = thin.getQuote.bind(thin);
    thin.getQuote = async (p, sig) => {
      const q = await quote(p, sig);
      return q ? {...q, providerData: {priceImpactBps: "2130"}} : q;
    };
    const res = await engineOver([thin]).requoteRoute(request({from: USDT_ETH, to: USDC_ETH, amountIn: 3_000_000n}), {provider: "uniswap"});
    expect(res).toEqual({route: null, reason: "Loses 21.3% to price impact"});
  });

  it("a venue that isn't built here", async () => {
    expect(await engineOver([venue("lifi", {min: "1"})]).requoteRoute(request(), {provider: "relay"})).toEqual({route: null, reason: "Not available in this browser right now"});
  });
});

/**
 * A venue with several routes (D47, CCTP 0.6.0): getQuotes lists them in a dry round without a routeId; getQuote with
 * a routeId answers that route alone, without one its default (the first). Every call is recorded.
 */
function routesVenue(name: string, routes: Record<string, {min: string; eta: number}>) {
  const calls: {method: "getQuote" | "getQuotes"; routeId?: string}[] = [];
  const ids = Object.keys(routes);
  const quoteOf = (params: QuoteParams, routeId: string): Quote => ({
    provider: name,
    routeId,
    intentId: `dry:${name}:${routeId}`,
    depositAddress: "",
    depositMemo: null,
    txRequest: {to: "0x00000000000000000000000000000000000000aa", data: "0x", value: "0"},
    sourceAmount: params.amountIn,
    destAmount: routes[routeId]!.min,
    minDestAmount: routes[routeId]!.min,
    feeUsd: 0,
    etaSeconds: routes[routeId]!.eta,
    reliability: 0.9,
    validUntilMs: Date.now() + 60_000,
  });
  const v: CrossChainProvider & {calls: typeof calls} = {
    name,
    calls,
    enabled: () => true,
    supportsRoute: () => true,
    getQuote: async (params) => {
      calls.push({method: "getQuote", ...(params.routeId !== undefined ? {routeId: params.routeId} : {})});
      const id = params.routeId ?? ids[0]!;
      return ids.includes(id) ? quoteOf(params, id) : null;
    },
    getQuotes: async (params) => {
      calls.push({method: "getQuotes"});
      return (params.routeId !== undefined ? [params.routeId] : ids).filter((id) => ids.includes(id)).map((id) => quoteOf(params, id));
    },
    buildDeposit: async () => {
      throw new Error("not built in tests");
    },
    trackIntent: async () => ({state: "pending"}),
  };
  return v;
}

describe("a venue with several routes (D47: CCTP Fast and Standard)", () => {
  // Standard pays out more (no Circle fee) but takes 18 minutes: within the tie band, Fast ranks best.
  const cctp = () => routesVenue("cctp", {fast: {min: "4999230", eta: 45}, standard: {min: "5000000", eta: 1080}});

  it("a round lists each route with its routeId, asked through getQuotes", async () => {
    const v = cctp();
    const final = await engineOver([v, venue("relay", {min: "4990000", eta: 5})]).quoteRoutes(live(), () => {});
    expect(final!.routes.filter((r) => r.provider === "cctp").map((r) => r.routeId).sort()).toEqual(["fast", "standard"]);
    expect(final!.routes.find((r) => r.provider === "relay")!.routeId).toBeUndefined();
    expect(v.calls).toEqual([{method: "getQuotes"}]);
  });

  it("the review re-quotes exactly the reviewed route — Fast stays Fast though Standard pays more", async () => {
    const v = cctp();
    const res = await engineOver([v]).requoteRoute(request(), {provider: "cctp", routeId: "fast"});
    expect(res.route).toMatchObject({provider: "cctp", routeId: "fast", minDestAmount: 4_999_230n, etaSeconds: 45});
    expect(v.calls).toEqual([{method: "getQuote", routeId: "fast"}]);
    const std = await engineOver([cctp()]).requoteRoute(request(), {provider: "cctp", routeId: "standard"});
    expect(std.route).toMatchObject({routeId: "standard", minDestAmount: 5_000_000n});
  });

  it("one refusal row per venue, and none for a venue that quoted (the router rejects each bad candidate on its own)", async () => {
    const twice = routesVenue("cctp", {fast: {min: "4999230", eta: 45}});
    twice.getQuotes = async (params) => {
      const q = (await twice.getQuote({...params, routeId: "fast"}))!;
      return [q, {...q}];
    };
    const both = await engineOver([twice]).quoteRoutes(live(), () => {});
    expect(both!.routes).toEqual([]);
    expect(both!.rejections.filter((x) => x.provider === "cctp")).toHaveLength(1);
    const half = routesVenue("cctp", {fast: {min: "4999230", eta: 45}});
    half.getQuotes = async (params) => {
      const q = (await half.getQuote({...params, routeId: "fast"}))!;
      const {routeId: _drop, ...bare} = q;
      return [q, bare];
    };
    const one = await engineOver([half]).quoteRoutes(live(), () => {});
    expect(one!.routes.map((r) => r.routeId)).toEqual(["fast"]);
    expect(one!.rejections).toEqual([]);
  });

  it("a route of over an hour is never the default pick while a sooner one exists (Linea's Standard: up to 32 h)", async () => {
    // Fast's fee (20 bps) is outside the router's tie band: the auction ranks the free 32 h Standard best.
    const linea = routesVenue("cctp", {fast: {min: "4990000", eta: 45}, standard: {min: "5000000", eta: 115_240}});
    const final = await engineOver([linea]).quoteRoutes(live(), () => {});
    expect(final!.routes.map((r) => [r.routeId, r.tags])).toEqual([
      ["fast", ["best"]],
      ["standard", []],
    ]);
    // Within the hour (Standard from an L2, ~20 min) the auction's pick stands.
    const l2 = routesVenue("cctp", {fast: {min: "4990000", eta: 45}, standard: {min: "5000000", eta: 1180}});
    const kept = await engineOver([l2]).quoteRoutes(live(), () => {});
    expect(kept!.routes[0]).toMatchObject({routeId: "standard", tags: ["best"]});
  });

  it("a route the venue no longer offers is gone, never replaced by its other one", async () => {
    const fastOnly = routesVenue("cctp", {fast: {min: "4999230", eta: 45}});
    const res = await engineOver([fastOnly]).requoteRoute(request(), {provider: "cctp", routeId: "standard"});
    expect(res.route).toBeNull();
  });
});

describe("swapStatus", () => {
  it("asks the provider's tracker through the router; unknown states read as pending", async () => {
    const v = {...venue("lifi"), trackIntent: vi.fn(async () => ({state: "completed" as const, destTxHash: "0xdest"}))};
    const engine = engineOver([v]);
    const res = await engine.swapStatus("awk1.lifi.intent-1.0xsrc", "eip155:42161");
    expect(res.status).toBe("completed");
    expect(res.transactions).toEqual([{hash: "0xdest", type: "destination"}]);
    expect(v.trackIntent).toHaveBeenCalledWith(expect.objectContaining({intentId: "intent-1", sourceTxHash: "0xsrc"}));
    expect(res).not.toHaveProperty("depositReceived");
  });

  it("carries the venue's 'deposit arrived' that swap2-core's status drops (NEAR's PROCESSING: still pending)", async () => {
    const arrived = {...venue("near_intents"), trackIntent: vi.fn(async () => ({state: "pending" as const, depositReceived: true}))};
    const waiting = {...venue("relay"), trackIntent: vi.fn(async () => ({state: "pending" as const, depositReceived: false}))};
    const engine = engineOver([arrived, waiting]);
    // Two polls at once: each call reads its own venue's answer, never the other's.
    const [a, w] = await Promise.all([engine.swapStatus("awk1.near_intents.dep-1", "bitcoin:mainnet"), engine.swapStatus("awk1.relay.r-1", "eip155:1")]);
    expect(a).toEqual({status: "pending", transactions: [], depositReceived: true});
    expect(w).toEqual({status: "pending", transactions: []});
    expect(arrived.trackIntent).toHaveBeenCalledWith(expect.objectContaining({intentId: "dep-1"}));
  });
});

describe("one block per comparison round (swap2-core 0.18.0, D54)", () => {
  /** A venue that records each request's blockNumber; `honours`: it prices at that block and names it, as Uniswap does. */
  const pinning = (name: string, honours: boolean) => {
    const seen: (string | undefined)[] = [];
    const v = venue(name, {min: "4990000"});
    const quote = v.getQuote.bind(v);
    const p: CrossChainProvider = {
      ...v,
      ...(honours ? {honorsBlockNumber: true} : {}),
      getQuote: async (params, sig) => {
        seen.push(params.blockNumber);
        const q = await quote(params, sig);
        return q && honours && params.blockNumber ? {...q, blockNumber: params.blockNumber} : q;
      },
    };
    return {p, seen};
  };
  const engineWith = (providers: CrossChainProvider[], block: () => Promise<string | null>) => {
    const blockNumber = vi.fn(block);
    return {engine: createQuoteEngine({providers: () => providers, gasPrice: async () => null, blockNumber}), blockNumber};
  };

  it("reads the source chain's block once and hands it to every venue of the round", async () => {
    const uni = pinning("uniswap", true);
    const api = pinning("lifi", false);
    const {engine, blockNumber} = engineWith([uni.p, api.p], async () => "21000000");
    const snap = await engine.quoteRoutes(live(), () => {});
    expect(blockNumber).toHaveBeenCalledTimes(1);
    expect(blockNumber).toHaveBeenCalledWith("eip155:42161");
    expect(uni.seen).toEqual(["21000000"]);
    expect(api.seen).toEqual(["21000000"]);
    // The venue that honours it names the block, and its quote is kept.
    expect(snap?.routes.map((r) => r.provider).sort()).toEqual(["lifi", "uniswap"]);
  });

  it("asks for no block when no venue of the round honours one", async () => {
    const api = pinning("lifi", false);
    const {engine, blockNumber} = engineWith([api.p], async () => "21000000");
    await engine.quoteRoutes(live(), () => {});
    expect(blockNumber).not.toHaveBeenCalled();
    expect(api.seen).toEqual([undefined]);
  });

  it("quotes at \"latest\" when the block doesn't come (null, or a throw)", async () => {
    for (const block of [async () => null, async () => Promise.reject(new Error("rpc down"))]) {
      const uni = pinning("uniswap", true);
      const {engine} = engineWith([uni.p], block);
      const snap = await engine.quoteRoutes(live(), () => {});
      expect(uni.seen).toEqual([undefined]);
      expect(snap?.routes).toHaveLength(1);
    }
  });

  it("never pins the review's re-quote: it prices the latest state", async () => {
    const uni = pinning("uniswap", true);
    const {engine, blockNumber} = engineWith([uni.p], async () => "21000000");
    const res = await engine.requoteRoute(request(), {provider: "uniswap"});
    expect(res.route?.provider).toBe("uniswap");
    expect(blockNumber).not.toHaveBeenCalled();
    expect(uni.seen).toEqual([undefined]);
  });
});

describe("approvals already in place (D55): one allowance read per live round", () => {
  const SPENDER = "0x00000000000000000000000000000000000000aa";
  const token = USDT_ETH;
  const withSpender = (name: string) => ({...venue(name, {min: "4990000", sameChain: true, spender: SPENDER, gasLimit: "200000"}), spenders: () => [SPENDER]});
  const eth = {from: token, to: USDC_ETH};

  it("reads the wallet's allowance to the asked venues' spenders and marks the covered route", async () => {
    const allowances = vi.fn(async () => new Map([[SPENDER, 10n ** 12n]]));
    const engine = createQuoteEngine({providers: () => [withSpender("fynd")], gasPrice: async () => 1_000_000_000n, allowances, approvalSettings: () => ({reuse: true, keepUnspent: false})});
    const snap = await engine.quoteRoutes(live(eth), () => {}, {USDT: 1, USDC: 1, ETH: 2000});
    expect(allowances).toHaveBeenCalledWith("eip155:1", token.contract, ME, [SPENDER]);
    expect(snap?.routes[0]).toMatchObject({provider: "fynd", approvalInPlace: true});
    // 200 000 gas at 1 gwei, $2 000 ETH: no approval on top.
    expect(snap?.routes[0]?.gasUsd).toBeCloseTo(0.4, 6);
  });

  it("an allowance below the input, a failed read, or reuse off: the route keeps its approval", async () => {
    for (const [allowances, reuse] of [
      [async () => new Map([[SPENDER, 1n]]), true],
      [async () => Promise.reject(new Error("rpc")), true],
      [async () => new Map([[SPENDER, 10n ** 12n]]), false],
    ] as const) {
      const engine = createQuoteEngine({providers: () => [withSpender("fynd")], gasPrice: async () => 1_000_000_000n, allowances, approvalSettings: () => ({reuse, keepUnspent: false})});
      const snap = await engine.quoteRoutes(live(eth), () => {}, {USDT: 1, USDC: 1, ETH: 2000});
      expect(snap?.routes[0]?.approvalInPlace).toBeUndefined();
      expect(snap?.routes[0]?.gasUsd).toBeCloseTo(0.51, 6);
    }
  });

  it("no read for a preview round, a native source, or a venue that names no spender", async () => {
    const allowances = vi.fn(async () => new Map<string, bigint>());
    const engine = createQuoteEngine({providers: () => [withSpender("fynd")], gasPrice: async () => null, allowances});
    await engine.quoteRoutes({mode: "preview", req: {...request(eth), recipient: undefined, refundAddress: undefined}} as never, () => {});
    await engine.quoteRoutes(live({from: {...token, contract: null, symbol: "ETH"}, to: USDC_ETH}), () => {});
    const plain = createQuoteEngine({providers: () => [venue("fynd", {min: "4990000", sameChain: true, spender: SPENDER})], gasPrice: async () => null, allowances});
    await plain.quoteRoutes(live(eth), () => {});
    expect(allowances).not.toHaveBeenCalled();
  });
});
