/**
 * The review's "Approval" row, told what is already in place (D55): the source token's allowance to the route's
 * spender, read once per review from the page's public client. The engine reads it again at Confirm and decides; this
 * only says beforehand what it will do — no approval when the allowance is exactly the input, or (allowanceReuse
 * "sufficient", APPROVAL_REUSE_VENUES, not a venue held to exact approvals on this chain) when it covers the input.
 */
import {useEffect, useState} from "react";
import {erc20Abi, type Address} from "viem";
import type {QuoteRequest, WebRoute} from "../../contracts/routes";
import {getRuntimeConfig} from "../../config";
import {publicClient} from "../../catalog";
import {appProviders, ORDER_VENUES, PERMIT2_VENUES} from "../../swap";
import {approvalPolicy} from "../../execute/execute";

/** Whether the engine will skip the approval for this allowance: exactly the input, or covering it when reuse is on. */
export function approvalSkipped(allowance: bigint, amountIn: bigint, reuse: boolean): boolean {
  return allowance === amountIn || (reuse && allowance > amountIn);
}

/** The venue holds its spender to exact, revoked approvals on this chain (KyberSwap's owner-managed routers): a throw counts as yes. */
function exactOnly(provider: string, chain: string): boolean {
  const p = appProviders().find((x) => x.name === provider);
  if (!p?.exactAllowanceOnly) return false;
  try {
    return p.exactAllowanceOnly(chain) !== false;
  } catch {
    return true;
  }
}

/** The allowance in place when the engine will spend from it with no approval (shown as "Already approved"), else null. */
export function useApprovalInPlace(req: QuoteRequest, route: WebRoute | null): bigint | null {
  const [found, setFound] = useState<{key: string; amount: bigint} | null>(null);
  const from = req.from;
  const spender = route?.approvalSpender ?? null;
  // A CoW order's allowance and 0x's Permit2 one follow their own rules (D48, D38): the row says those.
  const eligible =
    !!route &&
    !!spender &&
    from.family === "evm" &&
    from.contract !== null &&
    from.payMode !== "deposit" &&
    !ORDER_VENUES.has(route.provider) &&
    !PERMIT2_VENUES.has(route.provider) &&
    !getRuntimeConfig().demo;
  const key = eligible ? `${from.caip2}|${from.contract}|${req.refundAddress}|${spender}|${route.provider}` : "";
  useEffect(() => {
    if (!key || !spender || !from.contract) return;
    let live = true;
    const chainId = Number(from.caip2.slice("eip155:".length));
    publicClient(chainId)
      .readContract({address: from.contract as Address, abi: erc20Abi, functionName: "allowance", args: [req.refundAddress as Address, spender as Address]})
      .then((amount) => live && setFound({key, amount}))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [key, spender, from.contract, from.caip2, req.refundAddress]);
  if (!eligible || !route || found?.key !== key) return null;
  const reuse = approvalPolicy(getRuntimeConfig().approvals, route.provider, from).reuseAllowance && !exactOnly(route.provider, from.caip2);
  return approvalSkipped(found.amount, req.amountIn, reuse) ? found.amount : null;
}
