// @vitest-environment node
/**
 * Live Nordstern (D72), read-only (opt-in: SWAP_LIVE=1). Two things against the real API and public RPCs:
 * - the router's dry auction as this page builds it in Public mode, on Ethereum, Base and Arbitrum: a Nordstern row
 *   next to the other same-network venues (printed with each venue's output);
 * - an execution up to the wallet: the page's Nordstern provider quotes for an account that holds the input, the
 *   module checks the answer, the router's code hash, the executor's code and simulates it; the engine builds the plan,
 *   checkPlanBrowser holds it to the review with the venue's rule (pins + the module's header check) and planWrites arm
 *   the gate; the wallet — a fake that REJECTS every request (EIP-1193 4001) — records what the gate let through.
 *   Nothing is signed or sent. NORDSTERN_OWNER: an EOA holding a little ETH on the three chains (reads only).
 */
import {describe, expect, it} from "vitest";
import {CrossChainRouter, RouterSwap2Protocol} from "@anywalletkit/protocol-swap2-router";
import {WalletAccountReadOnlyEvm} from "@anywalletkit/wallet-evm";
import {NORDSTERN_CHAINS} from "@anywalletkit/protocol-swap2-nordstern/pins";
import {DEFAULT_RUNTIME_CONFIG} from "../../../src/config";
import type {ProviderName} from "../../../src/contracts/config";
import type {ReviewedSwap} from "../../../src/contracts/execution";
import {buildProviders} from "../../../src/swap/providers";
import {checkPlanBrowser, createSwapGate, planWrites, SwapReviewMismatch} from "../../../src/execute/gate";
import {gateAccount} from "../../../src/execute/accounts/gated";
import {engineConfig} from "../../../src/execute/execute";
import {venueRule} from "../../../src/execute/pins";
import {createProviderStores} from "../../../src/swap/stores";

const LIVE = process.env.SWAP_LIVE === "1";
// The page's EVM preview sample: a public account that holds ETH on every chain here (reads and simulations only).
const OWNER = process.env.NORDSTERN_OWNER ?? "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
const ZERO = "0x0000000000000000000000000000000000000000";
const CHAINS = [
  {id: 1, name: "Ethereum", usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"},
  {id: 8453, name: "Base", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"},
  {id: 42161, name: "Arbitrum", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831"},
] as const;

/** The page's providers in Public mode (KyberSwap's keyless API, no cp0x slot), only the same-network venues asked here. */
function publicProviders(only: readonly ProviderName[]) {
  const off = Object.fromEntries(Object.keys(DEFAULT_RUNTIME_CONFIG.providers).map((k) => [k, false]));
  const on = Object.fromEntries(only.map((k) => [k, true]));
  return buildProviders({...DEFAULT_RUNTIME_CONFIG, providers: {...off, ...on} as never}, createProviderStores(), {kyberswapDirect: true});
}

async function execute(chainId: number, destToken: string, amountIn: bigint, fromContract: string | null = null) {
  const caip2 = `eip155:${chainId}`;
  const rpc = [...DEFAULT_RUNTIME_CONFIG.evmRpc[chainId]!];
  const router = new CrossChainRouter(publicProviders(["nordstern"]), {});
  const reads = new WalletAccountReadOnlyEvm(OWNER, {provider: rpc, chainId});
  const asked: {method: string; what: string}[] = [];
  const reject = (method: string, what: string): never => {
    asked.push({method, what});
    throw Object.assign(new Error("User rejected the request (live test)"), {code: 4001});
  };
  const raw = {
    getAddress: async () => OWNER,
    getChainId: async () => chainId,
    getBalance: () => reads.getBalance(),
    getAllowance: (t: string, s: string) => reads.getAllowance(t, s),
    getTokenInfo: (t: string) => reads.getTokenInfo(t),
    quoteSendTransaction: (tx: never) => reads.quoteSendTransaction(tx),
    sendTransaction: async (tx: {to: string; data?: string}) => reject("sendTransaction", `${tx.to} ${String(tx.data).slice(0, 10)}`),
    waitForTransaction: async () => {},
    signTypedData: async (td: {primaryType?: string}) => reject("signTypedData", String(td.primaryType)),
  };
  const gate = createSwapGate(caip2, () => {});
  const reviewed: ReviewedSwap = {
    provider: "nordstern",
    fromChain: caip2,
    fromContract,
    amountIn,
    destChain: caip2,
    destToken,
    recipient: OWNER,
    refundAddress: OWNER,
    minOut: 1n,
    slippageBps: 50,
    approvalSpender: fromContract ? NORDSTERN_CHAINS[chainId]!.router : null,
    nativeFee: 0n,
  };
  let plan: {source: string; to?: string; min: bigint; approvals: string[]; why: string | null; tampered: string | null} | undefined;
  const protocol = new RouterSwap2Protocol(
    gateAccount(raw as never, gate) as never,
    engineConfig({
      fromChain: caip2,
      router: router.only("nordstern"),
      reviewExecution: (p) => {
        const why = checkPlanBrowser(p, reviewed, venueRule("nordstern"));
        // The same live plan with its calldata paying someone else must be refused by the header check (the plan's own
        // recipient field unchanged): the owner's address in the packed header replaced by another.
        const s = p.source;
        const swapped = s.kind === "call" && s.data ? s.data.toLowerCase().replace(OWNER.slice(2).toLowerCase(), "000000000000000000000000000000000000dead") : undefined;
        const tampered = swapped && s.kind === "call" ? checkPlanBrowser({...p, source: {...s, data: swapped}}, reviewed, venueRule("nordstern")) : "no call";
        const approvals = p.approvals.map((a) => `${a.spender} ${a.amount}`);
        plan = {source: p.source.kind, ...(p.source.kind === "call" ? {to: p.source.to} : {}), min: p.minDestAmount, approvals, why, tampered};
        if (why) throw new SwapReviewMismatch(why);
        gate.arm(planWrites(p, undefined, reviewed).writes);
      },
    }),
  );
  const error = await protocol
    .swap2({fromToken: fromContract ?? "ETH", toToken: destToken, fromTokenAmount: amountIn, recipient: OWNER, refundAddress: OWNER, minAmountOut: 1n, slippage: 0.005})
    .then(() => null, (e: unknown) => e as Error);
  return {error, asked, plan};
}

describe.skipIf(!LIVE)("live: Nordstern, read-only", () => {
  it.each(CHAINS)("$name: a dry auction shows a Nordstern row beside the other same-network venues", async ({id, usdc}) => {
    const router = new CrossChainRouter(publicProviders(["uniswap", "curve", "kyberswap", "nordstern", "cow"]), {});
    const set = await router.getQuotes({
      sourceChain: `eip155:${id}`,
      sourceToken: ZERO,
      destChain: `eip155:${id}`,
      destToken: usdc,
      amountIn: "1000000000000000000",
      destAddress: OWNER,
      refundAddress: OWNER,
      slippageBps: 50,
      dry: true,
    } as never);
    if (!set) throw new Error(`no route at all: ${router.lastRejections.join(" | ")}`);
    const rows = set.quotes.map((q) => ({venue: q.provider, routeId: q.routeId, out: (Number(q.destAmount) / 1e6).toFixed(2), min: (Number(q.minDestAmount) / 1e6).toFixed(2), gas: q.gasEstimate}));
    console.log(JSON.stringify({chain: id, rows, rejections: set.rejections.map((r) => r.slice(0, 160))}));
    const n = set.quotes.find((q) => q.provider === "nordstern");
    expect(n).toBeDefined();
    expect(n!.txRequest).toBeUndefined();
    expect(n!.providerData?.approvalAddress).toBeUndefined(); // native in: no approval
    const best = Math.max(...set.quotes.map((q) => Number(q.destAmount)));
    // Within 2 % of the best row (a sanity bound, not a ranking claim).
    expect(Number(n!.destAmount)).toBeGreaterThan(best * 0.98);
  }, 60_000);

  it.each(CHAINS)("$name: 0.001 ETH → USDC reaches the wallet only as the pinned router's IceCreamSwap(), and is rejected there", async ({id, usdc}) => {
    const r = await execute(id, usdc, 1_000_000_000_000_000n);
    console.log(JSON.stringify({chain: id, plan: r.plan && {...r.plan, min: r.plan.min.toString()}, asked: r.asked, error: r.error?.message.slice(0, 200)}));
    expect(r.plan?.why).toBeNull();
    expect(r.plan?.tampered).toMatch(/not the reviewed one.*\[recipient\]/);
    expect(r.plan?.to).toBe(NORDSTERN_CHAINS[id]!.router);
    expect(r.asked).toEqual([{method: "sendTransaction", what: `${NORDSTERN_CHAINS[id]!.router} 0x3f0bde25`}]);
    expect(r.error?.message).toMatch(/reject/i);
  }, 90_000);

  it("Base: 5 USDC → ETH asks the wallet first for an approval of exactly the input to the pinned router, and stops at its rejection", async () => {
    const usdc = CHAINS[1].usdc;
    const router = NORDSTERN_CHAINS[8453]!.router;
    const r = await execute(8453, ZERO, 5_000_000n, usdc);
    console.log(JSON.stringify({chain: 8453, plan: r.plan && {...r.plan, min: r.plan.min.toString()}, asked: r.asked, error: r.error?.message.slice(0, 200)}));
    expect(r.plan?.why).toBeNull();
    expect(r.plan?.approvals).toEqual([`${router} 5000000`]);
    expect(r.asked).toEqual([{method: "sendTransaction", what: `${usdc.toLowerCase()} 0x095ea7b3`}]);
    expect(r.error?.message).toMatch(/reject/i);
  }, 90_000);
});
