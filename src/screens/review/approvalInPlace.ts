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
import {approvalPolicy, exactAllowanceOnlyOf} from "../../execute/execute";

/** Whether the engine will skip the approval for this allowance: exactly the input, or covering it when reuse is on. */
export function approvalSkipped(allowance: bigint, amountIn: bigint, reuse: boolean): boolean {
  return allowance === amountIn || (reuse && allowance > amountIn);
}


/**
 * The allowance in place when the engine will spend from it with no approval (shown as "Already approved"), else null.
 * `active`: the sheet is on its review step — read again each time it gets there (a retry after an approval).
 */
export function useApprovalInPlace(req: QuoteRequest, route: WebRoute | null, active: boolean): bigint | null {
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
    if (!active || !key || !spender || !from.contract) return;
    let live = true;
    const chainId = Number(from.caip2.slice("eip155:".length));
    publicClient(chainId)
      .readContract({address: from.contract as Address, abi: erc20Abi, functionName: "allowance", args: [req.refundAddress as Address, spender as Address]})
      .then((amount) => live && setFound({key, amount}))
      .catch(() => live && setFound(null));
    return () => {
      live = false;
    };
  }, [active, key, spender, from.contract, from.caip2, req.refundAddress]);
  if (!active || !eligible || !route || found?.key !== key) return null;
  const venue = appProviders().find((x) => x.name === route.provider);
  const reuse = approvalPolicy(getRuntimeConfig().approvals, route.provider, from, exactAllowanceOnlyOf(venue, from.caip2)).reuseAllowance;
  return approvalSkipped(found.amount, req.amountIn, reuse) ? found.amount : null;
}
