// Copied from cp0x-elysium apps/mobile/lib/swap/gas.ts @756b115, plus gasless orders (CoW, D48) and the venues' own
// gas estimates (swap2-core 0.18.0, D54).
/**
 * What a route costs in source-chain gas, for the auction and the route list.
 * The router ranked routes on their guaranteed output alone, so on Ethereum a
 * route a cent better in price but dollars dearer in gas could be "Best".
 *
 * Two figures per route (D54):
 *   - expected (routeGasExpected): the quote's `gasEstimate` — the gas its
 *     source transaction is expected to use, no headroom — when it states one;
 *     otherwise the bound. Routes are ranked and shown ("gas ~$x") on it, so a
 *     venue whose limit carries headroom (Fynd: estimate × 1.3 + 80 000) is no
 *     longer charged for it, and a dry quote without a transaction (KyberSwap)
 *     is charged its stated gas instead of a flat call.
 *   - bound (routeGasUnits): the transaction's gas limit (an upper bound —
 *     "gas ≤ $x"); the review's native-balance check keeps reserving it.
 *
 * A deposit-address route is a plain transfer; a token source that names a
 * spender adds an approval to both — unless that approval is already in place
 * (`approved`, D55: the allowance read for the round covers it under the
 * approval policy). Non-EVM sources pay cents — counted as 0 so they still
 * rank on price. Pure — unit-tested in gas.test.ts.
 */

/** approve(spender, amount) on a typical ERC-20 (USDT's reset-to-0 is a second one, not counted). */
export const APPROVE_GAS = 55_000n;
export const NATIVE_TRANSFER_GAS = 21_000n;
export const TOKEN_TRANSFER_GAS = 65_000n;
/** A contract call whose quote names no limit. */
export const CALL_GAS = 200_000n;
/** A stated estimate is held to these, as the router's evmSourceGas holds it (router 0.9.0 `useGasEstimate`). */
export const GAS_ESTIMATE_MIN = 21_000n;
export const GAS_ESTIMATE_MAX = 3_000_000n;

export interface QuoteGasLike {
  provider?: string;
  txRequest?: {gasLimit?: string; approvalAddress?: string; to?: string} | undefined;
  /** swap2-core 0.17.0: the user signs the source leg and a solver sends it (a CoW order): no swap gas. */
  gasless?: boolean;
  /** A gasless order's spender (CoW's vault relayer) and whether a gas-free EIP-2612 permit replaces its approval ("offered" | "none"). */
  providerData?: {approvalAddress?: string; permit?: string} | undefined;
  /** swap2-core 0.18.0: the gas the main source transaction is expected to use (decimal digits; no approval, no headroom). */
  gasEstimate?: string;
  gasEstimateSource?: string;
}

/** The approval a token source adds, when the route names a spender (a dry quote may name it in providerData: KyberSwap's, D52). */
function approvalGas(q: QuoteGasLike, sourceIsToken: boolean, approved: boolean): bigint {
  return sourceIsToken && !approved && (q.txRequest?.approvalAddress ?? q.providerData?.approvalAddress) ? APPROVE_GAS : 0n;
}

/**
 * Gas units the route's source transactions take at most (approval included when the route names a spender). A
 * gasless order (CoW, D48) costs the user nothing but its approval, which a permit the token offers spares too.
 */
export function routeGasUnits(q: QuoteGasLike, sourceIsToken: boolean, approved = false): bigint {
  const t = q.txRequest;
  if (q.gasless && !t) return sourceIsToken && q.providerData?.permit !== "offered" ? APPROVE_GAS : 0n;
  const limit = t?.gasLimit && /^\d+$/.test(t.gasLimit) ? BigInt(t.gasLimit) : null;
  const main = limit ?? (t?.to ? CALL_GAS : sourceIsToken ? TOKEN_TRANSFER_GAS : NATIVE_TRANSFER_GAS);
  return main + approvalGas(q, sourceIsToken, approved);
}

/** The quote's own gas estimate in units, held to [GAS_ESTIMATE_MIN, GAS_ESTIMATE_MAX]; null when it states none usable. */
export function statedGas(q: QuoteGasLike): bigint | null {
  const e = q.gasEstimate;
  // Core's format (gasEstimateProblem): "0" or 1–10 digits without a leading zero, with its source; "0" is a gasless quote's.
  if (typeof e !== "string" || !/^(?:0|[1-9]\d{0,9})$/.test(e) || !q.gasEstimateSource) return null;
  const n = BigInt(e);
  if (n === 0n) return null;
  return n < GAS_ESTIMATE_MIN ? GAS_ESTIMATE_MIN : n > GAS_ESTIMATE_MAX ? GAS_ESTIMATE_MAX : n;
}

/** Gas units the route's source transactions are expected to use: the stated estimate (+ approval), else the bound. */
export function routeGasExpected(q: QuoteGasLike, sourceIsToken: boolean, approved = false): bigint {
  if (q.gasless && !q.txRequest) return routeGasUnits(q, sourceIsToken, approved);
  const stated = statedGas(q);
  return stated === null ? routeGasUnits(q, sourceIsToken, approved) : stated + approvalGas(q, sourceIsToken, approved);
}

/** Gas units × gas price (wei) in USD at the native coin's price. */
export function gasCostUsd(units: bigint, gasPriceWei: bigint, nativeUsd: number, nativeDecimals = 18): number {
  const wei = units * gasPriceWei;
  return (Number(wei) / 10 ** nativeDecimals) * nativeUsd;
}

/**
 * USD per quote: called, the expected cost (the auction's term, the row's "gas ~$x"); `.bound`, the most it can cost;
 * `.approved`, whether the quote's approval is already in place (D55) — neither figure counts it then.
 */
export interface GasPricer {
  (q: QuoteGasLike): number;
  bound: (q: QuoteGasLike) => number;
  approved?: (q: QuoteGasLike) => boolean;
}

/**
 * The auction's gas term for one request: USD per quote, or 0 when the source
 * isn't EVM or the gas / native price is unknown (ranking then stays on price —
 * a null would make the router drop USD values for the whole list).
 */
export function gasPricer(
  source: {evm: boolean; isToken: boolean},
  gasPriceWei: bigint | null,
  nativeUsd: number | undefined,
  approved?: (q: QuoteGasLike) => boolean,
): GasPricer {
  const of = (units: (q: QuoteGasLike, isToken: boolean, approved: boolean) => bigint) => (q: QuoteGasLike) =>
    source.evm && gasPriceWei !== null && nativeUsd !== undefined && nativeUsd > 0
      ? gasCostUsd(units(q, source.isToken, approved?.(q) ?? false), gasPriceWei, nativeUsd)
      : 0;
  return Object.assign(of(routeGasExpected), {bound: of(routeGasUnits), ...(approved ? {approved} : {})});
}

/**
 * How the router orders routes: the best net value (after gas) wins; only routes of exactly that value tie, and
 * then the faster wins. Test of 2026-12-10 (owner): no tie band — it was 0.0005 (0.05 %), which let Across
 * (~1 s) beat CCTP Standard (~20 min) on 1 bp less. The SDK's per-provider "reliability" hints are hand-set
 * constants, not measured — weighted 0.
 */
export const ROUTER_RANKING = {weights: "price:0.7,speed:0.3,reliability:0", tieBand: 0} as const;
