/**
 * The web's route row: the mobile RouteView plus how the payer executes it,
 * whether it needs a memo, and the venue's trust badge (ui-port.md §4.1). Kept
 * out of routes.ts so that file stays diffable against the wallet.
 */
import type {Quote} from "@anywalletkit/protocol-swap2-core/types";
import type {Execution, WebRoute} from "../contracts/routes";
import type {QuoteGasLike} from "./gas";
import {executionFloor, floorToleranceBps, FLOOR_TOLERANCE_BPS} from "./math";
import {toRouteView, type QuoteLike} from "./routes";

export {routeKey} from "./routeKey";
import {venueTrust} from "./venues";

/**
 * Venues whose route is always a wallet signature even though the dry quote
 * carries no txRequest: Chainflip's vault call is built only for a live quote,
 * Omniston's EVM source is a typed order and its TON source a jetton transfer
 * carrying its escrow order (built only for a live quote, its secret then
 * stored) or a DEX swap (USDT transferred to the DEX, or TON sent to it),
 * Symbiosis' TON source a jetton transfer carrying its bridge request — TON
 * contract calls, which a TON wallet signs only through execute's byte-exact
 * check (D35; chunk-K3EPNDVO.js:388-397, depositAddress ""; with btcSource off
 * it never names one), and LI.FI (0.8.0) and USDT0
 * (0.5.0) return a price-only quote, without its transaction, when it was
 * priced for a placeholder recipient or refund (a preview), and 0x's dry
 * quote is its `/swap/permit2/price` answer, which carries no transaction (a
 * Settler call, built only for a live quote; D38), and CoW's token sale is a
 * signed order with no transaction at all (D48), and KyberSwap's dry quote is its `/routes` answer, built into a
 * router call only for a live quote (D52), and Layerswap's dry quote is a
 * price alone — its swap, and the Depository call or Solana transaction that
 * funds it, exist only once a live quote created them (D64), and 1inch's dry
 * quote carries no transaction — execution always quotes afresh (D69), as Nordstern's (D72), and CCTP's dry quote
 * from Solana: its deposit_for_burn, signed by a fresh event account, is built only for a live quote (D73). Never offered as
 * a deposit address, so a QR payer reads "Needs a wallet that signs" instead
 * of a dead end.
 */
const SIGNED_ONLY: ReadonlySet<string> = new Set(["chainflip", "omniston", "symbiosis", "lifi", "usdt0", "stargate", "zeroex", "cow", "kyberswap", "layerswap", "oneinch", "oneinch_fusion", "uniswapx", "nordstern", "cctp"]);

/**
 * A venue whose payment from some networks is a transfer to its own address carrying the swap's memo, which its dry
 * quote can't show yet (the swap is created only at Confirm): Layerswap from TON (D64; its Tron and Bitcoin sources
 * are off). Such a route is a deposit a wallet signs, the memo riding as the comment — and, like every memo route, never
 * one for a QR payer: a payment without the memo would sit with the venue, credited to no swap.
 */
const memoDepositFrom = (provider: string, chain: string | undefined): boolean =>
  provider === "layerswap" && chain !== undefined && !chain.startsWith("eip155:") && !chain.startsWith("solana:");

/**
 * txRequest present (or a signed-only venue) → the wallet signs; else the payer sends to a deposit address. `fromChain`
 * (the source network) marks a memo deposit (memoDepositFrom).
 */
export function executionOf(q: Pick<Quote, "provider" | "txRequest">, fromChain?: string): Execution {
  if (memoDepositFrom(q.provider, fromChain)) return "deposit";
  return q.txRequest || SIGNED_ONLY.has(q.provider) ? "calldata" : "deposit";
}

/**
 * Venues whose `feeUsd` leaves out the bridge fee they charge on top (`nativeFee`): USDT0 reports its protocol fees only
 * (protocol-swap2-usdt0 0.5.3 chunk-7FQDRYVI.js:333/520), so its Legacy Mesh into Tron read "fees $0.30" with ≈ $13 of
 * LayerZero fee on top. LI.FI's `feeUsd` sums its feeCosts, which already list it ("LayerZero native fee", included:
 * false; protocol-swap2-lifi 0.8.3 chunk-G26GE46T.js:1126). Stargate (0.1.0) reports `feeUsd` 0 (`feeUsdKnown`
 * false) and lists its LayerZero messaging fee as a `network` row it doesn't price (≈ 0.00085 ETH from Arbitrum on
 * 2026-11-17, sealed with headroom that the endpoint refunds).
 */
const FEE_USD_WITHOUT_BRIDGE_FEE: ReadonlySet<string> = new Set(["usdt0", "stargate"]);

/**
 * An Omniston swap on TON's route, step by step (D35 part C): the DEX each step names (`providerData.routeSteps`, the
 * package's own record of the quote's route; a split step reads `split(…)`, more routes `N-routes`), `[]` when it
 * can't be read; undefined for anything but an Omniston swap. Only ever a reason to refuse.
 */
function tonSwapSteps(q: QuoteLike): string[] | undefined {
  if (q.provider !== "omniston" || q.providerData?.settlement !== "swap") return undefined;
  try {
    const steps = JSON.parse(q.providerData.routeSteps ?? "") as unknown;
    return Array.isArray(steps) ? steps.map((x) => String((x as {protocol?: unknown} | null)?.protocol ?? "")) : [];
  } catch {
    return [];
  }
}

/**
 * toRouteView + the web fields. `native`: the source chain's native coin at its price, for the bridge fee in USD;
 * `slippageBps`: the setting it was quoted at, which sets its execution margin (floorBps).
 */
export function toWebRoute(
  q: QuoteLike & Partial<Pick<Quote, "depositMemo" | "routeId">>,
  source?: {chain: string; isToken: boolean},
  gasUsd?: (q: QuoteGasLike) => number,
  native?: {usd: number; decimals: number},
  slippageBps?: number,
): WebRoute {
  const view = toRouteView(q, source, gasUsd);
  const bridgeFeeUsd =
    native && view.nativeFee > 0n && FEE_USD_WITHOUT_BRIDGE_FEE.has(q.provider) ? (Number(view.nativeFee) / 10 ** native.decimals) * native.usd : 0;
  const steps = tonSwapSteps(q);
  return {
    ...view,
    ...(q.routeId !== undefined ? {routeId: q.routeId} : {}),
    execution: executionOf(q, source?.chain),
    hasMemo: (typeof q.depositMemo === "string" && q.depositMemo !== "") || memoDepositFrom(q.provider, source?.chain),
    trust: venueTrust(q.provider),
    ...(bridgeFeeUsd > 0 ? {bridgeFeeUsd} : {}),
    ...(steps ? {tonSwapSteps: steps} : {}),
    ...(slippageBps !== undefined ? {floorBps: Number(floorToleranceBps(slippageBps))} : {}),
  };
}

/** The minimum a route is held to — what the list, the summary and the review show, and the swap enforces. */
export const routeFloor = (route: Pick<WebRoute, "minDestAmount" | "floorBps">): bigint =>
  executionFloor(route.minDestAmount, route.floorBps !== undefined ? BigInt(route.floorBps) : FLOOR_TOLERANCE_BPS);

/** A route that takes longer than this is never the default pick while a route known to be faster exists (D47). */
export const SLOW_ROUTE_S = 3600;

/**
 * The auction's "best", unless it takes over an hour (CCTP's Standard from Linea: up to 32 h, D47) while a route known
 * to arrive within the hour exists: then "best" moves to the top of those by value (the router's relativeValue, then the
 * larger guaranteed output) — the list's default pick. The slow route stays listed, with its ETA, for the user to take.
 * An unknown ETA (0) never counts as fast. Returns the routes as given when nothing moves.
 */
export function preferSoonBest<R extends Pick<WebRoute, "tags" | "etaSeconds" | "relativeValue" | "minDestAmount">>(routes: readonly R[]): R[] {
  const best = routes.find((r) => r.tags.includes("best"));
  if (!best || best.etaSeconds <= SLOW_ROUTE_S) return [...routes];
  const soon = routes.filter((r) => r.etaSeconds > 0 && r.etaSeconds <= SLOW_ROUTE_S);
  if (!soon.length) return [...routes];
  const pick = soon.reduce((a, b) => (b.relativeValue > a.relativeValue || (b.relativeValue === a.relativeValue && b.minDestAmount > a.minDestAmount) ? b : a));
  return routes.map((r) =>
    r === best ? {...r, tags: r.tags.filter((t) => t !== "best")} : r === pick ? {...r, tags: ["best", ...r.tags.filter((t) => t !== "best" && t !== "fastest")]} : r,
  );
}

