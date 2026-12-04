/**
 * Why a swap failed, for the outcome report (2026-12-04: two KyberSwap swaps reverted having used 96–97% of the gas
 * limit the wallet set, and the swaps chat only said "failed"). A fixed code, never free text:
 *
 *   out_of_gas  the source transaction reverted having used at least OUT_OF_GAS_PCT of its gas limit — the wallet's
 *               estimate was too low (a call that runs out of gas leaves its caller 1/64 of it, so a revert this
 *               close to the limit is an out-of-gas one);
 *   reverted    it reverted with gas to spare (or its gas couldn't be read);
 *   cancelled   the wallet replaced it before it was mined;
 *   venue       the transaction went through, and the venue reported the swap failed or expired.
 *
 * With an EVM source transaction, `gasPct` is the share of its gas limit it used. Best-effort: a receipt that can't
 * be read leaves `reverted` without it.
 */
import type {Hash} from "viem";
import type {SwapRecord} from "../contracts/activity";
import {chainByCaip2Web, publicClient} from "../catalog";
import {SOURCE_CANCELLED_TEXT, SOURCE_REVERTED_TEXT} from "./inflight";

export type FailCause = "out_of_gas" | "reverted" | "cancelled" | "venue";

export interface Failure {
  cause: FailCause;
  gasPct?: number;
}

export const OUT_OF_GAS_PCT = 95;

/** The share of `limit` that `used` is, in whole percent (rounded down, at most 100). */
export const gasShare = (used: bigint, limit: bigint): number | null => (limit > 0n ? Number(((used > limit ? limit : used) * 100n) / limit) : null);

async function evmRevert(chainId: number, hash: string): Promise<Failure> {
  const client = publicClient(chainId);
  const [receipt, tx] = await Promise.all([client.getTransactionReceipt({hash: hash as Hash}), client.getTransaction({hash: hash as Hash})]);
  const pct = gasShare(receipt.gasUsed, tx.gas);
  if (pct === null) return {cause: "reverted"};
  return {cause: pct >= OUT_OF_GAS_PCT ? "out_of_gas" : "reverted", gasPct: pct};
}

/** Why `r` failed; null for a record that isn't a failed swap (delivered, refunded, never sent). */
export async function readFailure(r: SwapRecord): Promise<Failure | null> {
  if (r.status === "cancelled" && r.error === SOURCE_CANCELLED_TEXT) return {cause: "cancelled"};
  if (r.status === "failed" && r.error === SOURCE_REVERTED_TEXT) {
    const chain = chainByCaip2Web(r.fromChain);
    if (chain?.family !== "evm" || !chain.chainId || !r.sourceHash) return {cause: "reverted"};
    try {
      return await evmRevert(chain.chainId, r.sourceHash);
    } catch {
      return {cause: "reverted"};
    }
  }
  if (r.status === "failed" || r.status === "expired" || r.status === "cancelled") return {cause: "venue"};
  return null;
}
