/**
 * The approval policy (D55), shared by the route list (what a route will ask for), the review and the execution: which
 * venues may spend from an allowance already in place, and whether the engine will send an approval for a given one.
 * Pure — unit-tested in approvals.test.ts and through execute's flow tests.
 */
import type {CrossChainProvider} from "@anywalletkit/protocol-swap2-core/types";
import type {SwapToken} from "../contracts/domain";
import {ORDER_VENUES, PERMIT2_VENUES} from "./providerMeta";

/**
 * Venues an allowance above the input may be spent from (allowanceReuse "sufficient", D55): those whose own check of
 * the transaction they build binds what it pulls to exactly the input (swap2-core README "Approvals": with a larger
 * allowance, the token no longer caps the pull — the venue's check does). KyberSwap's owner-managed routers are held
 * to exact, revoked approvals by the module itself (`exactAllowanceOnly`) whatever this says.
 */
export const APPROVAL_REUSE_VENUES: ReadonlySet<string> = new Set([
  // Checked 2026-11-30 at each installed release: every one refuses a build that pulls other than the input.
  "fynd", // checkFyndTransaction: the calldata spends exactly amountIn (TychoRouterV3)
  "kyberswap", // the decoded amount and the input split equal amountIn; its generic-build routers stay exact anyway
  "uniswap", // v3: one exactInput(Single) leg of amountIn; v4: the SwapProxy pulls exactly the input, exact SETTLE
  "curve", // Router NG exchange sells exactly the input (selector pinned)
  "balancer", // the Vault enforces limits = exactly the input; every hop sells it
  "stargate", // sendToken re-encoded with amountLD = the input, byte-equal
  "cctp", // depositForBurn burns exactly the input
  "relay", // RelayDepository deposit of the input; the variant that takes the whole allowance is refused
  "across", // SpokePool inputAmount = the input, depositor = the signer
  "thorchain", // depositWithExpiry of sourceAmount to the pinned router
]);

/**
 * The venue holds its spender to exact, revoked approvals on this chain (swap2-core 0.18.0 `exactAllowanceOnly`:
 * KyberSwap's owner-managed routers) — read as the engine reads it: a throw, or any answer but `false`, is yes.
 */
export function exactAllowanceOnlyOf(p: Pick<CrossChainProvider, "exactAllowanceOnly"> | undefined, chain: string): boolean {
  if (!p?.exactAllowanceOnly) return false;
  try {
    return p.exactAllowanceOnly(chain) !== false;
  } catch {
    return true;
  }
}

/**
 * An execution's approval policy (D55): the viewer's settings, only from a token on an EVM chain; reuse only through
 * a venue above, and neither option where the venue holds its spender to exact approvals (`exactOnly`) — the engine
 * would ignore them there, and the gate keeps its strict revoke-to-0 rule.
 */
export function approvalPolicy(
  settings: {reuse: boolean; keepUnspent: boolean},
  provider: string,
  from: Pick<SwapToken, "family" | "contract">,
  exactOnly = false,
  venues: ReadonlySet<string> = APPROVAL_REUSE_VENUES,
): {reuseAllowance: boolean; keepUnspent: boolean} {
  const evmToken = from.family === "evm" && from.contract !== null && !exactOnly;
  return {reuseAllowance: evmToken && settings.reuse && venues.has(provider), keepUnspent: evmToken && settings.keepUnspent};
}

/** Whether the engine skips the approval for this allowance: exactly the input, or covering it when reuse is on. */
export function approvalSkipped(allowance: bigint, amountIn: bigint, reuse: boolean): boolean {
  return allowance === amountIn || (reuse && allowance > amountIn);
}

/**
 * Whether a route's approval is already in place: the allowance read for its spender (`allowances`, lowercase keys)
 * makes the engine skip it under the policy above. A CoW order's allowance and 0x's Permit2 one follow their own rules
 * (D48, D38): never. Unknown (not read, or the read failed): no — the route keeps its approval.
 */
export function approvalInPlace(o: {
  provider: string;
  spender: string | null | undefined;
  allowances: ReadonlyMap<string, bigint>;
  amountIn: bigint;
  from: Pick<SwapToken, "family" | "contract" | "caip2">;
  settings: {reuse: boolean; keepUnspent: boolean};
  venue?: Pick<CrossChainProvider, "exactAllowanceOnly">;
}): boolean {
  if (!o.spender || ORDER_VENUES.has(o.provider) || PERMIT2_VENUES.has(o.provider)) return false;
  const allowance = o.allowances.get(o.spender.toLowerCase());
  if (allowance === undefined) return false;
  const reuse = approvalPolicy(o.settings, o.provider, o.from, exactAllowanceOnlyOf(o.venue, o.from.caip2)).reuseAllowance;
  return approvalSkipped(allowance, o.amountIn, reuse);
}
