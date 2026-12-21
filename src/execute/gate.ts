/**
 * The review → sign handshake (engine.md §7, ARCHITECTURE.md D10) — mobile
 * lib/swap/gate.ts (756b115) as ONE instance per execution instead of a
 * module singleton.
 *
 *   1. The review shows one route. After Confirm the engine fetches the live
 *      quote and hands its exact plan to `reviewExecution` before any
 *      approval or signature. `checkPlanBrowser` refuses a plan that is not
 *      the reviewed route; `planWrites` turns an accepted plan into the exact
 *      writes it will make, and only those are armed on this execution's gate.
 *   2. Every write the engine asks the account for must CONSUME one armed
 *      write (same method, target, calldata, value / amount) before anything
 *      reaches the wallet. A write nothing armed disarms the rest.
 *   3. The only standing permission is revoking an allowance THIS execution
 *      granted (approve(spender, 0)), the engine's cleanup after a failure.
 *   4. A Permit2 signature transfer (0x, D38) arms exactly two more: the
 *      signature of the plan's own rebuilt PermitTransferFrom (domain, types,
 *      message, all of it), and the swap call carrying exactly the signature
 *      the wallet returned for it (`data ++ uint256(len) ++ sig`) — nothing
 *      else typed is signed, and the call matches no other appended bytes.
 *   6. A UniswapX order (D70) arms exactly its Permit2 witness order: the same permit and order as the plan's, read
 *      back by the SDK's Permit2 reader (this owner, the source token, exactly the input, a pinned reactor). A 1inch
 *      Fusion order (D70) arms its Limit Order Protocol order, the whole typed payload as the plan's.
 *   5. A CoW order (GPv2, D48) arms its EIP-2612 permit when the plan has one (this owner, the source token, the
 *      vault relayer, exactly the plan's allowance, the order's own expiry) and the order itself: every field as
 *      the plan's order, re-held to the review by the SDK's own GPv2 reader — its `appData` may change only after
 *      that permit was signed (the hook that carries it). A native-coin sale is one eth-flow `createOrder` call.
 *
 * Pure (viem's ABI codec, and the catalog's address checks for TON) — unit-tested in tests/unit/execute/gate.test.ts.
 */
import {decodeFunctionData, encodeFunctionData, erc20Abi} from "viem";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import type {Quote, QuoteParams, RemotePins} from "@anywalletkit/protocol-swap2-core/types";
import {cctpVerifyQuote} from "@anywalletkit/protocol-swap2-cctp/provider";
import {FINALITY_FAST, FINALITY_STANDARD, cctpEndpoint, isSolanaEndpoint} from "@anywalletkit/protocol-swap2-cctp/config";
import {solanaIntentId} from "@anywalletkit/protocol-swap2-cctp/solana";
import {solanaWalletAddress} from "../swap/recipient";
import {PERMIT2_ADDRESS, PERMIT2_TRANSFER_TYPES, appendPermit2Signature} from "@anywalletkit/protocol-swap2-core/util";
import {GPV2_ORDER_FIELDS, GPV2_VAULT_RELAYER, assertGpv2Order, assertGpv2Permit, isGpv2Order, readPermit2WitnessOrder, samePermit2WitnessOrder} from "@anywalletkit/protocol-swap2-core";
import {FUSION_DOMAIN_NAME, FUSION_DOMAIN_VERSION, FUSION_ORDER_TYPES, MAKER_TRAITS, checkFusionOrder} from "@anywalletkit/protocol-swap2-1inch/fusion";
import {FUSION_SETTLEMENTS} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {ONEINCH_CHAINS, oneInchNativeSwaps} from "@anywalletkit/protocol-swap2-1inch/router";
import {checkUniswapXOrder, uniswapXNativeOutputRefused, uniswapXOrderFromTypedData} from "@anywalletkit/protocol-swap2-uniswapx/orders";
import {UNISWAPX_COSIGNERS, UNISWAPX_REACTORS, uniswapXPermit2OrderSpenders} from "@anywalletkit/protocol-swap2-uniswapx/provider";
import {COW_DEPLOYMENTS, decodeEthFlowCall, deploymentOf} from "@anywalletkit/protocol-swap2-cow";
import {nordsternChain} from "@anywalletkit/protocol-swap2-nordstern/pins";
import {checkNordsternTransaction, nordsternRefusalText} from "@anywalletkit/protocol-swap2-nordstern/router";
import type {ChainFamily} from "../contracts/domain";
import type {ReviewedSwap} from "../contracts/execution";
import {checkTonPlan, type TonBodyCheck} from "./tonPlan";

/** How a Tron memo becomes `raw_data.data` bytes: utf8 text (the default) or a 0x-hex binary note (Chainflip). */
export type MemoEncoding = "utf8" | "hex";

/** One write the reviewed plan makes, in the shape the engine hands the account. */
export type ArmedWrite =
  /**
   * sendTransaction: an EVM call / deposit, a native deposit elsewhere. `body` = TON text comment, `bodyBoc` = TON cell
   * body, `memo` = Tron / NEAR memo. `permit2Signed`: `data` is the swap's calldata BEFORE its Permit2 signature; the
   * call matches only with exactly the signature this execution's armed permit got from the wallet appended (D38).
   */
  | {kind: "call"; to: string; data?: string; value: bigint; body?: string; bodyBoc?: string; memo?: string; memoEncoding?: MemoEncoding; permit2Signed?: true}
  /** transfer: a token deposit (SPL, jetton, TRC-20, NEP-141). */
  | {kind: "transfer"; token: string; recipient: string; amount: bigint; memo?: string; memoEncoding?: MemoEncoding}
  /** sendSerialized: a provider-built Solana transaction (the account's own guard simulates it). */
  | {kind: "serialized"; tx: string}
  /** signTypedData: a gasless order; the message as stable JSON. */
  | {kind: "typed"; message: string}
  /** signTypedData: a Permit2 PermitTransferFrom (swap2-core 0.13.0, D38); the WHOLE payload (domain, types, primaryType, message) as stable JSON. */
  | {kind: "permit2"; typedData: string}
  /** signTypedData: a CoW order's EIP-2612 permit (swap2-core 0.17.0, D48), held to exactly these values by the SDK's reader. */
  | {kind: "gpv2Permit"; owner: string; token: string; value: bigint; chainId: number; deadline: number}
  /**
   * signTypedData: a CoW (GPv2) order (D48). `expect`: what the SDK's reader holds it to (the plan's own order binds
   * the rest); `fields`: the plan's order, every field but `appData`, as stable JSON; `appData`: the plan's — another
   * one matches only once this arm's permit was signed.
   */
  | {kind: "gpv2Order"; expect: Gpv2Expect; fields: string; appData: string}
  /** signTypedData: a UniswapX Permit2 witness order (D70), matched by the SDK's reader to the plan's: same permit, same order. */
  | {kind: "permit2Order"; typedData: string; expect: {chainId: number; token: string; amount: bigint; spender: string; self: string}}
  /** signTypedData: a 1inch Fusion order (D70); the whole payload (domain, types, primaryType, message) as stable JSON. */
  | {kind: "fusionOrder"; typedData: string};

/** assertGpv2Order's expectation without its clock (the gate reads the time when the wallet is asked). */
export interface Gpv2Expect {
  self: string;
  token: string;
  amount: string;
  chainId: number;
  recipient: string;
  destToken: string;
  minDest: string;
}

/** The engine account methods that write, as the gate names them. */
export type WriteMethod = "sendTransaction" | "transfer" | "sendSerialized" | "signTypedData";

/** One write the engine asked for: which chain the gate guards, which method, the engine's first argument. */
export interface WriteIntent {
  chain: string;
  method: WriteMethod;
  raw: unknown;
}

/**
 * Wallet prompts and mined approvals are human-paced in a browser (2-3 prompts), so the armed writes live
 * 15 minutes from each (re)arm — mobile's 5 minutes would expire under a user reading a prompt.
 */
export const ARM_TTL_MS = 15 * 60_000;

/**
 * An allowance this execution may take back: to 0, or — `lower`, a CoW order's restore (D48) — to anything below what
 * it granted; with `restoreTo` (allowanceReuse's restore, D55) to exactly that value, read before the approval was sent.
 */
export interface Revoke {
  token: string;
  spender: string;
  lower?: true;
  restoreTo?: bigint;
}

/** A write reached the account that the reviewed plan did not arm: refused before the wallet saw it. `answered`: nothing was sent. */
export class SwapGateRefusal extends Error {
  readonly answered = true;
  constructor(message = "A transaction didn't match the reviewed route — it was refused before signing.") {
    super(message);
    this.name = "SwapGateRefusal";
  }
}

/** The live plan is not the reviewed route (thrown from reviewExecution): nothing was signed. `message` = the reason. */
export class SwapReviewMismatch extends Error {
  readonly answered = true;
  constructor(message: string) {
    super(message);
    this.name = "SwapReviewMismatch";
  }
}

/** EVM hex compares case-insensitively; everything else (base58, base64, TON friendly) verbatim. */
export const same = (a: string | undefined, b: string | undefined): boolean => {
  if (a === undefined || b === undefined) return a === b;
  return a.startsWith("0x") && b.startsWith("0x") ? a.toLowerCase() === b.toLowerCase() : a === b;
};

const toBig = (v: unknown): bigint | undefined => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === "string" && /^(0x[0-9a-fA-F]+|\d+)$/.test(v)) return BigInt(v);
  return v === undefined ? 0n : undefined;
};

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** JSON with sorted keys and bigints as strings — two typed-data messages compare by content, not key order. */
export function stableJson(v: unknown): string {
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** `data ++ uint256(len) ++ signature`, or undefined when either isn't usable (the engine's own appendPermit2Signature). */
function signedCalldata(data: string | undefined, signature: string | undefined): string | undefined {
  if (data === undefined || signature === undefined) return undefined;
  try {
    return appendPermit2Signature(data, signature);
  } catch {
    return undefined;
  }
}

/**
 * Does the engine's write (`method`, first argument `raw`) equal the armed one? `permitSignature`: what the wallet
 * returned for this execution's armed Permit2 permit, the only bytes a `permit2Signed` call may carry after its data.
 * Exported for the tests.
 */
export function matches(w: ArmedWrite, method: string, raw: unknown, permitSignature?: string, permitSigned = false, nowMs = Date.now()): boolean {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  switch (w.kind) {
    case "call": {
      if (method !== "sendTransaction") return false;
      const data = str(r.data);
      const want = w.permit2Signed ? signedCalldata(w.data, permitSignature) : w.data;
      if (w.permit2Signed && want === undefined) return false;
      return (
        same(str(r.to), w.to) &&
        (data === undefined ? want === undefined : want !== undefined && data.toLowerCase() === want.toLowerCase()) &&
        toBig(r.value) === w.value &&
        // A TON text comment and a cell body are not interchangeable; neither is a memo that wasn't reviewed.
        (typeof r.body === "string" || r.body === undefined ? str(r.body) === w.body : false) &&
        str(r.bodyBoc) === w.bodyBoc &&
        str(r.memo) === w.memo &&
        // The same memo as hex or as text puts different bytes on chain.
        str(r.memoEncoding) === w.memoEncoding
      );
    }
    case "transfer":
      return (
        method === "transfer" &&
        same(str(r.token), w.token) &&
        same(str(r.recipient), w.recipient) &&
        toBig(r.amount) === w.amount &&
        str(r.memo) === w.memo &&
        str(r.memoEncoding) === w.memoEncoding
      );
    case "serialized":
      return method === "sendSerialized" && raw === w.tx;
    case "typed":
      return method === "signTypedData" && stableJson(r.message) === w.message;
    case "permit2":
      return method === "signTypedData" && stableJson(raw) === w.typedData;
    case "gpv2Permit":
      if (method !== "signTypedData" || r.primaryType !== "Permit") return false;
      try {
        const p = assertGpv2Permit(stableJson(raw), {self: w.owner, token: w.token, value: w.value, chainId: w.chainId, deadline: w.deadline});
        return p.amount === w.value && p.deadline === w.deadline;
      } catch {
        return false;
      }
    case "permit2Order": {
      if (method !== "signTypedData" || r.primaryType !== "PermitWitnessTransferFrom") return false;
      try {
        const nowMs = Date.now();
        const a = readPermit2WitnessOrder(stableJson(raw), {...w.expect, nowMs});
        const b = readPermit2WitnessOrder(w.typedData, {...w.expect, nowMs});
        return samePermit2WitnessOrder(a, b);
      } catch {
        return false;
      }
    }
    case "fusionOrder":
      return method === "signTypedData" && stableJson(raw) === w.typedData;
    case "gpv2Order": {
      if (method !== "signTypedData" || r.primaryType !== "Order") return false;
      let order: {appData: string; message: Record<string, unknown>};
      try {
        order = assertGpv2Order(stableJson(raw), GPV2_VAULT_RELAYER, {...w.expect, now: Math.floor(nowMs / 1000)});
      } catch {
        return false;
      }
      if (gpv2Fields(order.message) !== w.fields) return false;
      return order.appData.toLowerCase() === w.appData.toLowerCase() || permitSigned;
    }
  }
}

/** A GPv2 order's fields but `appData`, lowercased, as stable JSON: two builds of one order compare equal. */
function gpv2Fields(message: Record<string, unknown>): string {
  return stableJson(Object.fromEntries(GPV2_ORDER_FIELDS.filter((f) => f.name !== "appData").map((f) => [f.name, String(message[f.name]).toLowerCase()])));
}

/** approve(spender, amount) calldata — byte-identical to the engine's own approveData. */
export const approveData = (spender: string, amount: bigint): `0x${string}` =>
  encodeFunctionData({abi: erc20Abi, functionName: "approve", args: [spender as `0x${string}`, amount]});

/** The spender and amount of approve(spender, amount) calldata, or null for anything else. */
export function readApprove(data: unknown): {spender: string; amount: bigint} | null {
  if (typeof data !== "string" || !data.toLowerCase().startsWith("0x095ea7b3")) return null;
  try {
    const d = decodeFunctionData({abi: erc20Abi, data: data as `0x${string}`});
    if (d.functionName !== "approve") return null;
    const [spender, amount] = d.args;
    return {spender, amount};
  } catch {
    return null;
  }
}

/**
 * The exact writes an accepted plan makes, in order, plus the allowances it may revoke. `tonBodyBoc`: the cell
 * body the engine decoded for a TON contract call (the plan only says there is one) — the BoC checkTonPlan read (D35).
 */
export function planWrites(
  plan: Swap2ExecutionPlan,
  tonBodyBoc?: string,
  reviewed?: Pick<ReviewedSwap, "fromContract" | "refundAddress">,
  opts: {restore?: boolean} = {},
): {writes: ArmedWrite[]; revokes: Revoke[]} {
  const writes: ArmedWrite[] = plan.approvals.map((a) => ({
    kind: "call" as const,
    to: a.token,
    data: approveData(a.spender, a.amount),
    value: 0n,
  }));
  // A CoW order's cleanup puts the allowance back where it was (swap2-core 0.17.0), which may be above 0: it may lower
  // what this execution granted, never raise it (D48).
  // With allowanceReuse "sufficient" (D55, `restore`) a failed swap puts a smaller allowance the account already had back
  // where it was (approve(spender, previous)) rather than at 0: likewise only ever below what this execution granted.
  // A UniswapX order's Permit2 allowance is shared like a CoW order's (swap2-core 0.20.0): put back where it was (D70).
  const lower =
    opts.restore === true ||
    (plan.source.kind === "typed-order" && (isGpv2Order(plan.source.typedData) || orderKindOf(plan.source.typedData) === "permit2"));
  const revokes = plan.approvals.map((a) => ({token: a.token, spender: a.spender, ...(lower ? {lower: true as const} : {})}));
  const s = plan.source;
  const ton = plan.fromChain.startsWith("ton:");
  switch (s.kind) {
    case "call":
      if (s.cellBody && !tonBodyBoc) throw new SwapReviewMismatch("the TON deposit body is missing");
      // A Permit2 transfer (D38): its permit, exactly as the plan carries it, before the call that spends it.
      if (s.permit2Transfer !== undefined) {
        let td: unknown;
        try {
          td = JSON.parse(s.permit2Transfer);
        } catch {
          throw new SwapReviewMismatch("the Permit2 transfer to sign is malformed");
        }
        writes.push({kind: "permit2", typedData: stableJson(td)});
      }
      writes.push({
        kind: "call",
        to: s.to,
        ...(s.data !== undefined ? {data: s.data} : {}),
        value: s.value,
        ...(s.cellBody ? {bodyBoc: tonBodyBoc!} : s.memo !== undefined ? (ton ? {body: s.memo} : {memo: s.memo}) : {}),
        ...(s.memoEncoding !== undefined ? {memoEncoding: s.memoEncoding} : {}),
        ...(s.permit2Transfer !== undefined ? {permit2Signed: true as const} : {}),
      });
      break;
    case "token-transfer":
      writes.push({
        kind: "transfer",
        token: s.token,
        recipient: s.recipient,
        amount: s.amount,
        ...(s.memo !== undefined ? {memo: s.memo} : {}),
        ...(s.memoEncoding !== undefined ? {memoEncoding: s.memoEncoding} : {}),
      });
      break;
    case "serialized":
      writes.push({kind: "serialized", tx: s.serializedTx});
      break;
    case "typed-order": {
      if (isGpv2Order(s.typedData)) {
        writes.push(...gpv2Writes(plan, s.typedData, reviewed));
        break;
      }
      const order = orderKindOf(s.typedData);
      if (order === "permit2") {
        writes.push(permit2OrderWrite(plan, s.typedData, reviewed));
        break;
      }
      if (order === "fusion") {
        writes.push({kind: "fusionOrder", typedData: stableJson(JSON.parse(s.typedData))});
        break;
      }
      let td: {message?: unknown};
      try {
        td = JSON.parse(s.typedData) as {message?: unknown};
      } catch {
        throw new SwapReviewMismatch("the order to sign is malformed");
      }
      writes.push({kind: "typed", message: stableJson(td.message)});
      break;
    }
  }
  return {writes, revokes};
}

/**
 * A CoW order's writes (D48): its permit first when the plan has one, then the order. checkPlanBrowser accepted the
 * plan (gpv2Problem); the order's expectation is the plan's own, which checkPlan held to the review.
 */
function gpv2Writes(plan: Swap2ExecutionPlan, typedData: string, r: Pick<ReviewedSwap, "fromContract" | "refundAddress"> | undefined): ArmedWrite[] {
  const chainId = evmChainId(plan.fromChain);
  if (!r?.fromContract || chainId === null) throw new SwapReviewMismatch("an order signature for a swap this page can't hold it to");
  const expect: Gpv2Expect = {
    self: r.refundAddress,
    token: r.fromContract,
    amount: plan.sourceAmount.toString(),
    chainId,
    recipient: plan.recipient,
    destToken: plan.destToken,
    minDest: plan.minDestAmount.toString(),
  };
  let order: {appData: string; message: Record<string, unknown>};
  try {
    order = assertGpv2Order(typedData, GPV2_VAULT_RELAYER, {...expect, now: Math.floor(Date.now() / 1000)});
  } catch (e) {
    throw new SwapReviewMismatch(`the order to sign is not the reviewed swap (${e instanceof Error ? e.message : "unreadable"})`);
  }
  const permits: ArmedWrite[] = (plan.permits ?? []).map((p) => ({kind: "gpv2Permit", owner: r.refundAddress, token: p.token, value: p.amount, chainId, deadline: p.deadline}));
  return [...permits, {kind: "gpv2Order", expect, fields: gpv2Fields(order.message), appData: order.appData}];
}

/**
 * What the live quote is held to: the reviewed floor, asked with the reviewed slippage. Without the slippage a
 * venue falls back to its own default (NEAR Intents: 1 %), its live minimum lands under the floor a 0.5 % review
 * promised even at an unchanged price, and the swap is refused.
 */
export const executionConstraints = (r: Pick<ReviewedSwap, "minOut" | "slippageBps">) => ({
  minAmountOut: r.minOut,
  slippage: r.slippageBps / 10_000,
});

/**
 * The most nanoTON a TON cell-body deposit may attach as gas (0.5 TON): checkPlan's allowance (the mobile one), the
 * engine's `tonGasCeiling` (execute.ts), and tonGate.ts checkTonCall's cap on a contract call (D35).
 */
export const TON_BODY_GAS = 500_000_000n;

/**
 * Why a plan's reused allowance (swap2-core 0.18.0 `plan.reusedAllowance`, D55) is not one this execution may spend
 * from, or null. Only when this execution asked for `allowanceReuse: "sufficient"` (`reuse`); then only the reviewed
 * token, the reviewed spender (the route's pinned one, held to the venue's pins by checkPlanBrowser's approvals rule
 * through the review), this network, covering the reviewed input — and with no approval beside it.
 */
export function reusedAllowanceProblem(
  plan: Swap2ExecutionPlan,
  r: Pick<ReviewedSwap, "fromContract" | "approvalSpender" | "amountIn">,
  reuse: boolean,
  venue?: VenueRule,
): string | null {
  const ru = plan.reusedAllowance;
  if (!ru) return null;
  if (!reuse) return "an existing approval this swap wasn't set to use";
  if (!r.fromContract || !same(ru.token, r.fromContract)) return "an existing approval for another token";
  if (!r.approvalSpender || !same(ru.spender, r.approvalSpender)) return "an existing approval for a spender you didn't review";
  // The spender the swap spends through is one of the venue's own pins, as an approval's would be (checkPlanBrowser).
  if (venue?.kind !== "pins" || !venue.pins.spenders(plan.fromChain).some((x) => same(x, ru.spender))) return "an existing approval for a contract the app doesn't trust";
  const id = plan.fromChain.startsWith("eip155:") ? Number(plan.fromChain.slice("eip155:".length)) : undefined;
  if (ru.chainId !== undefined && ru.chainId !== id) return "an existing approval on another network";
  if (ru.amount < r.amountIn) return "an existing approval that doesn't cover the amount";
  if (plan.approvals.length) return "an approval beside the existing one";
  return null;
}

/** Why the live plan is not the reviewed route, or null (mobile checkPlan, verbatim). */
export function checkPlan(plan: Swap2ExecutionPlan, r: ReviewedSwap): string | null {
  if (plan.provider !== r.provider) return `the route moved to ${plan.provider}`;
  if (plan.fromChain !== r.fromChain || plan.destChain !== r.destChain || !same(plan.destToken, r.destToken))
    return "the networks or the token changed";
  if (!same(plan.recipient, r.recipient)) return "the recipient changed";
  if (!same(plan.refundAddress, r.refundAddress)) return "the refund address changed";
  if (plan.sourceAmount !== r.amountIn) return "the amount changed";
  if (plan.minDestAmount < r.minOut) return "the guaranteed output dropped below what you reviewed";
  // A CoW order's allowance also covers the account's other open orders of the token (swap2-core 0.17.0, D48): never
  // less than the input. Only the GPv2 vault relayer takes one (gpv2Problem), and it moves nothing without a signed order.
  // A UniswapX order's Permit2 allowance likewise covers the account's other open orders of the token (D70).
  const gpv2 = plan.source.kind === "typed-order" && (isGpv2Order(plan.source.typedData) || orderKindOf(plan.source.typedData) === "permit2");
  for (const a of plan.approvals) {
    if (!r.fromContract || !same(a.token, r.fromContract)) return "an approval for another token";
    if (!r.approvalSpender || !same(a.spender, r.approvalSpender)) return "an approval for a spender you didn't review";
    if (a.amount !== r.amountIn && a.amount !== 0n && !(gpv2 && a.amount > r.amountIn && a.amount < GPV2_ALLOWANCE_CEILING)) return "an approval for another amount";
  }
  const s = plan.source;
  // Bridge messaging fees move a little between quotes; twice the reviewed one is the ceiling.
  const extra = r.nativeFee * 2n;
  if (s.kind === "call") {
    const tonGas = plan.fromChain.startsWith("ton:") && s.cellBody ? TON_BODY_GAS : 0n;
    const ceiling = (r.fromContract ? 0n : r.amountIn) + extra + tonGas;
    if (s.value > ceiling) return "the transaction sends more than you reviewed";
  }
  if (s.kind === "token-transfer" && (!r.fromContract || !same(s.token, r.fromContract) || s.amount !== r.amountIn))
    return "the deposit is not the reviewed token or amount";
  return null;
}

/**
 * How a venue's EVM source may look, beyond checkPlan (engine.md §7.3, defence in depth):
 * - `pins`: the contracts its calldata may call and the spenders it may approve, from the provider package itself;
 *   such a venue always sends calldata, so a bare transfer is refused too. `check`: the venue's own reader of the
 *   call, held to the review once the pins passed (Nordstern's packed header, D72). `permit2`: it may ask for a Permit2
 *   signature transfer (0x, D38) — held by permit2Problem to Permit2's own PermitTransferFrom for exactly this swap,
 *   its deadline no further than `maxSeconds` away (the package's own bound); a venue without it never gets one;
 * - `deposit`: it only pays a deposit address (NEAR Intents) — a bare value send or the engine's exact ERC-20
 *   `transfer(depositAddress, amountIn)`, never an approval or other calldata;
 * - `gpv2`: CoW Protocol (D48) — a signed GPv2 order for a token sale, an eth-flow `createOrder` for a native one
 *   (gpv2Problem), the canonical vault relayer as the only spender, by approval or by EIP-2612 permit.
 */
export type VenueRule =
  | {
      kind: "pins";
      pins: Pick<RemotePins, "callTargets" | "spenders">;
      permit2?: {maxSeconds: number};
      check?: (plan: Swap2ExecutionPlan, r: ReviewedSwap) => string | null;
      /**
       * The venue's own reader of its Solana source (CCTP's deposit_for_burn, D73), run on every plan from Solana: such a
       * venue pays from Solana only by a provider-built transaction that this reader holds to the review — a bare SOL
       * send or SPL transfer is refused. A venue without it keeps the SDK account's guard alone on Solana.
       */
      solana?: (plan: Swap2ExecutionPlan, r: ReviewedSwap) => string | null;
    }
  | {kind: "deposit"}
  | {kind: "gpv2"}
  /** UniswapX (D70): a Permit2 witness order to a pinned reactor; approvals to Permit2 only. */
  | {kind: "uniswapx"}
  /** 1inch Fusion (D70): a Limit Order Protocol order on the chain's pinned router; approvals to that router only. */
  | {kind: "fusion"};

const plainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]): boolean => {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};
const UINT256_MAX = (1n << 256n) - 1n;
const decimalUint = (v: unknown): bigint | null => (typeof v === "string" && /^(?:0|[1-9]\d{0,77})$/.test(v) && BigInt(v) <= UINT256_MAX ? BigInt(v) : null);

/**
 * Why a plan's Permit2 signature transfer (swap2-core 0.13.0: `source.permit2Transfer`, 0x's Settler, D38) is not
 * exactly the one this reviewed swap may sign, or null. On top of the engine's own reader (`readPermit2Transfer`), the
 * gate holds it to: a venue whose rule takes one; a token sale of the reviewed token (never a native one), no native
 * value with it, calldata to spend it, approvals to canonical Permit2 only; and the payload itself to exactly
 * `{domain, types, primaryType, message}` with the Permit2 domain on the source chain (name "Permit2", that chain id,
 * the canonical contract), Permit2's PermitTransferFrom / TokenPermissions types and nothing else (no EIP712Domain,
 * no witness), the reviewed token and EXACTLY the reviewed input as `permitted`, the call's own target — a pinned
 * Settler (checkPlanBrowser) — as the spender, a uint256 nonce, and a deadline in the future and at most the venue's
 * `maxSeconds` away. No other typed data is ever armed for a Permit2 venue.
 */
export function permit2Problem(plan: Swap2ExecutionPlan, r: ReviewedSwap, venue: VenueRule | undefined, nowMs = Date.now()): string | null {
  const s = plan.source;
  if (s.kind !== "call" || s.permit2Transfer === undefined) return null;
  if (venue?.kind !== "pins" || !venue.permit2) return `a Permit2 signature from a venue the app doesn't take one from (${plan.provider})`;
  if (!r.fromContract) return "a Permit2 signature on a native-coin sale";
  if (s.value !== 0n) return "native coin sent along with a Permit2 transfer";
  if (s.data === undefined) return "a Permit2 signature without the swap that spends it";
  for (const a of plan.approvals) if (!same(a.spender, PERMIT2_ADDRESS)) return "an approval to something other than Permit2";
  const id = evmChainId(plan.fromChain);
  let td: unknown;
  try {
    td = JSON.parse(s.permit2Transfer);
  } catch {
    return "the Permit2 transfer to sign is malformed";
  }
  if (!plainObject(td) || !exactKeys(td, ["domain", "types", "primaryType", "message"])) return "the Permit2 transfer to sign is malformed";
  const {domain, types, primaryType, message} = td;
  if (!plainObject(domain) || !exactKeys(domain, ["name", "chainId", "verifyingContract"]) || domain.name !== "Permit2") return "a signature for another contract than Permit2";
  if (domain.chainId !== id) return "a Permit2 signature for another network";
  if (typeof domain.verifyingContract !== "string" || !same(domain.verifyingContract, PERMIT2_ADDRESS)) return "a signature for another contract than Permit2";
  if (primaryType !== "PermitTransferFrom" || stableJson(types) !== stableJson(PERMIT2_TRANSFER_TYPES)) return "a Permit2 signature of another kind than a one-time transfer";
  if (!plainObject(message) || !exactKeys(message, ["permitted", "spender", "nonce", "deadline"])) return "a Permit2 signature of another kind than a one-time transfer";
  const permitted = message.permitted;
  if (!plainObject(permitted) || !exactKeys(permitted, ["token", "amount"])) return "a Permit2 signature of another kind than a one-time transfer";
  if (typeof permitted.token !== "string" || !same(permitted.token, r.fromContract)) return "a Permit2 signature for another token";
  if (decimalUint(permitted.amount) !== r.amountIn) return "a Permit2 signature for another amount";
  if (typeof message.spender !== "string" || !same(message.spender, s.to)) return "a Permit2 signature for a spender you didn't review";
  if (decimalUint(message.nonce) === null) return "the Permit2 transfer to sign is malformed";
  const deadline = decimalUint(message.deadline);
  const now = BigInt(Math.floor(nowMs / 1000));
  if (deadline === null || deadline <= now) return "a Permit2 signature that has already expired";
  if (deadline > now + BigInt(venue.permit2.maxSeconds)) return "a Permit2 signature that stays valid too long";
  return null;
}

/**
 * How a venue's Tron source may look (a TronLink payment): a TRX send or a TRC-20 transfer, never calldata, to
 * - `deposit`: the per-quote deposit address the venue named (NEAR Intents 1Click), with no memo;
 * - `vault`: one of the venue's pinned contracts (Chainflip's Tron Vault, from its package), with the hex note its SDK
 *   decoded and held to the request (destination, refund, minimum price) before the quote existed.
 * A venue with no Tron rule is never paid from a Tron wallet.
 */
export type TronRule = {kind: "deposit"} | {kind: "vault"; to: readonly string[]; memo: MemoEncoding};

/** A base58check Tron address (T…, 0x41 version byte); the checksum itself is verified by the account that builds the payment. */
const TRON_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

/**
 * A Tron source beyond checkPlan: no approval, no calldata or TON body, exactly the reviewed amount, sent to the
 * venue's deposit address or pinned contract and never back to the payer, a memo only where the venue's rule names
 * one (in its encoding). Returns why it is refused, or null.
 */
function checkTronPlan(plan: Swap2ExecutionPlan, r: ReviewedSwap, rule: TronRule | undefined): string | null {
  if (!rule) return `a Tron payment to a venue the app has no Tron rule for (${plan.provider})`;
  if (plan.approvals.length) return "an approval on a network that has none";
  const s = plan.source;
  if (s.kind !== "call" && s.kind !== "token-transfer") return "a payload this network doesn't carry";
  if (s.kind === "call" && (s.cellBody || s.chainId !== undefined || s.gasLimit !== undefined)) return "a payload this network doesn't carry";
  // Native: the exact input, nothing on top (checkPlan allows a bridge fee there); a token source never sends TRX.
  if (s.kind === "call" && (r.fromContract || s.value !== r.amountIn)) return "the transaction sends more than you reviewed";
  const to = s.kind === "call" ? s.to : s.recipient;
  if (!TRON_ADDRESS.test(to)) return "a deposit address that isn't a Tron address";
  if (same(to, r.refundAddress)) return "a deposit to your own address";
  if (rule.kind === "vault" && !rule.to.some((x) => same(x, to))) return "a payment to a contract the app doesn't trust";
  const memo = s.memo;
  // A Vault payment without its note can't be tied to a swap: it would sit at the Vault, never swapped or refunded.
  if (rule.kind === "vault" && memo === undefined) return "a payment to the venue's vault without its note";
  if (memo === undefined) return s.memoEncoding === undefined ? null : "a memo encoding without a memo";
  if (rule.kind !== "vault") return "a memo the review didn't show";
  if ((s.memoEncoding ?? "utf8") !== rule.memo) return "a memo in another encoding";
  if (rule.memo === "hex" && !/^0x(?:[0-9a-fA-F]{2}){1,512}$/.test(memo)) return "a malformed memo";
  return null;
}

const evmChainId = (caip2: string): number | null => (caip2.startsWith("eip155:") ? Number(caip2.slice("eip155:".length)) : null);

/**
 * checkPlan plus the browser's own checks: the payload kind must suit the chain family, chain ids must be the
 * source chain's, on EVM the venue's rule applies (`venue` undefined = a venue the app has no rule for: its
 * calldata is refused, a plain send passes on checkPlan alone), on Tron its Tron rule (`tron` undefined: refused), on
 * TON checkTonPlan (`tonBody`: the TON chunk's reader of the cell body the engine was handed; without it a contract
 * call is refused), and on NEAR only a deposit venue's payment. Returns why it is refused, or null.
 */
export function checkPlanBrowser(plan: Swap2ExecutionPlan, r: ReviewedSwap, venue?: VenueRule, tron?: TronRule, tonBody?: TonBodyCheck): string | null {
  const base = checkPlan(plan, r);
  if (base) return base;
  // The venue's route the review showed (D47): CCTP's Standard for Fast (or back) is another delivery and fee.
  if (plan.routeId !== r.routeId) return `the route moved to ${plan.routeId ?? "the venue's default"} from ${r.routeId ?? "the venue's default"}`;
  // An EIP-2612 permit only funds a CoW order (D48); no other venue's plan carries one.
  if (plan.permits?.length && venue?.kind !== "gpv2") return `a permit signature from a venue that never asks for one (${plan.provider})`;
  // A CoW venue is held to its own rule on every network, and only it signs a GPv2 order.
  if (venue?.kind === "gpv2") return gpv2Problem(plan, r);
  if (plan.source.kind === "typed-order" && isGpv2Order(plan.source.typedData)) return `a CoW order from a venue that isn't CoW (${plan.provider})`;
  if (venue?.kind === "uniswapx") return uniswapXProblem(plan, r);
  if (venue?.kind === "fusion") return fusionProblem(plan, r);
  if (plan.source.kind === "typed-order" && orderKindOf(plan.source.typedData) === "permit2")
    return `a UniswapX order from a venue that isn't UniswapX (${plan.provider})`;
  if (plan.source.kind === "typed-order" && orderKindOf(plan.source.typedData) === "fusion")
    return `a 1inch order from a venue that isn't 1inch Fusion (${plan.provider})`;
  const ns = plan.fromChain.split(":")[0];
  const s = plan.source;
  if (s.kind === "serialized" && ns !== "solana") return "a provider-built transaction on a network that doesn't take one";
  if (s.kind === "typed-order" && ns !== "eip155") return "an order signature on a network that doesn't take one";
  if (s.kind === "token-transfer" && ns === "eip155") return "an unexpected token transfer";
  if (s.kind === "call" && s.data !== undefined && ns !== "eip155") return "contract calldata on a network that doesn't take it";
  if (ns === "solana") {
    if (plan.approvals.length) return "an approval on a network that has none";
    if (s.kind === "call" && (s.memo !== undefined || s.cellBody)) return "a payload this network doesn't carry";
    if (s.kind === "token-transfer" && s.memo !== undefined) return "a memo the review didn't show";
    // A venue with its own Solana reader (CCTP, D73) pays from Solana only by the transaction that reader holds to the review.
    if (venue?.kind === "pins" && venue.solana) return s.kind === "serialized" ? venue.solana(plan, r) : "a Solana payment this venue never makes";
  }
  if (ns === "tron") return checkTronPlan(plan, r, tron);
  if (ns === "ton") return checkTonPlan(plan, r, tonBody);
  if (ns === "near") {
    // Only a deposit venue's payment is signed on NEAR: the exact input, as NEAR or the reviewed NEP-141, to the
    // quote's deposit address, with no memo (the review shows none). accounts/near.ts holds the transaction to it.
    if (venue?.kind !== "deposit") return `a NEAR payment from a venue the app has no deposit rule for (${plan.provider})`;
    if (plan.approvals.length) return "an approval on a network that has none";
    if ((s.kind === "call" && (s.memo !== undefined || s.cellBody)) || (s.kind === "token-transfer" && s.memo !== undefined))
      return "a memo the review didn't show";
    if (s.kind === "call" && (r.fromContract !== null || s.value !== r.amountIn)) return "the deposit is not the reviewed token or amount";
    const to = s.kind === "call" ? s.to : s.kind === "token-transfer" ? s.recipient : undefined;
    if (!to) return "a payment NEAR deposits never make";
    if (to === r.refundAddress) return "the deposit address is your own account";
    return null;
  }
  if (ns !== "eip155") return null;

  const id = evmChainId(plan.fromChain);
  for (const a of plan.approvals) if (a.chainId !== undefined && a.chainId !== id) return "an approval on another network";
  if (s.kind === "call") {
    if (s.chainId !== undefined && s.chainId !== id) return "a transaction for another network";
    if (s.memo !== undefined || s.cellBody) return "a payload this network doesn't carry";
  }
  const inList = (list: readonly string[], a: string) => list.some((x) => same(x, a));
  // A Permit2 signature transfer (D38) only from a venue whose rule takes one, held to exactly this swap.
  const permit = permit2Problem(plan, r, venue);
  if (permit) return permit;
  if (venue?.kind === "pins") {
    for (const a of plan.approvals)
      if (a.amount !== 0n && !inList(venue.pins.spenders(plan.fromChain), a.spender)) return "an approval for a contract the app doesn't trust";
    if (s.kind === "call") {
      if (s.data === undefined) return "a plain transfer this venue never makes";
      if (!inList(venue.pins.callTargets(plan.fromChain), s.to)) return "a call to a contract the app doesn't trust";
    }
    // A Permit2 venue signs nothing typed but its permit (checked above): no gasless order.
    if (venue.permit2 && s.kind === "typed-order") return "an order signature this venue never asks for";
    return venue.check ? venue.check(plan, r) : null;
  }
  if (venue?.kind === "deposit") {
    if (plan.approvals.length) return "an approval this venue never needs";
    if (s.kind === "typed-order") return "an order signature this venue never asks for";
    if (s.kind === "call" && s.data !== undefined) {
      const t = readTransfer(s.data);
      if (!r.fromContract || !same(s.to, r.fromContract) || !t || t.amount !== r.amountIn || s.value !== 0n)
        return "a contract call where a deposit was expected";
    }
    return null;
  }
  if (s.kind === "call" && s.data !== undefined) return `a contract call from a venue the app has no pins for (${plan.provider})`;
  if (s.kind === "typed-order") return `an order signature from a venue the app has no pins for (${plan.provider})`;
  return null;
}

const CCTP_THRESHOLD: Readonly<Record<string, number>> = {fast: FINALITY_FAST, standard: FINALITY_STANDARD};

/**
 * A CCTP plan between EVM and Solana (cctp 0.7, D73), or null; EVM ↔ EVM is left to its pins as before. The burn
 * itself — the EVM source's `depositForBurn` calldata, or the Solana source's serialized `deposit_for_burn` — is decoded
 * by the package's own `cctpVerifyQuote`, held to the REVIEW and not to the quote it came with: the request and the
 * quote it is checked as are rebuilt here from the reviewed route (its networks, USDC on both, the amount, the
 * recipient, the reviewed minimum as the floor and the reviewed Fast / Standard pick), with only the plan's burn bytes
 * and its own `minDestAmount` taken from the plan. The plan carries no intent id, so the quote is given the one the
 * review names and the package's intent-id comparison holds by construction: it adds nothing here, the decoded burn
 * does. A Solana recipient must be a wallet — a point on the ed25519 curve: USDC is minted to its USDC token account,
 * and an address off the curve (a program-derived one) has no key to ever move it. So the burn must be exactly the
 * reviewed amount of the source domain's native USDC, to the reviewed recipient (its USDC token account when it is a
 * Solana wallet; left-padded when it is an EVM address), on the destination's domain, with no destination caller, at
 * the reviewed finality, and with a `maxFee` that leaves at least the reviewed minimum. From EVM: one call to the
 * pinned TokenMessengerV2 with no value, the approval to it (the pins hold it too). From Solana: no lookup table,
 * signed by the reviewed wallet (fee payer, unsigned yet) and the burn's event account (a valid signature) and nobody
 * else, the compute budget at most the package's units and price, then deposit_for_burn on TokenMessengerMinterV2 with
 * the wallet's USDC account and CCTP's own PDAs. The SDK account then simulates it and holds what may leave the wallet
 * (the input, and SOL for the fee and the event account's rent).
 */
export function cctpSolanaProblem(plan: Swap2ExecutionPlan, r: ReviewedSwap): string | null {
  if (!plan.fromChain.startsWith("solana:") && !plan.destChain.startsWith("solana:")) return null;
  const src = cctpEndpoint(plan.fromChain);
  const dst = cctpEndpoint(plan.destChain);
  if (!src || !dst || src === dst) return "a CCTP transfer between networks it doesn't pin";
  const threshold = r.routeId !== undefined ? CCTP_THRESHOLD[r.routeId] : undefined;
  if (threshold === undefined) return "a CCTP transfer without the Fast or Standard route you reviewed";
  if (isSolanaEndpoint(src) ? r.fromContract !== src.usdc : !same(r.fromContract ?? undefined, src.usdc)) return "a CCTP burn of another token than the source network's USDC";
  if (isSolanaEndpoint(dst) && !solanaWalletAddress(r.recipient)) return "a CCTP transfer into Solana to an address no wallet signs for (off the ed25519 curve)";
  const s = plan.source;
  let txRequest: NonNullable<Quote["txRequest"]>;
  if (s.kind === "serialized") txRequest = {serializedTx: s.serializedTx, value: "0"};
  else if (s.kind === "call")
    txRequest = {
      to: s.to,
      ...(s.data !== undefined ? {data: s.data} : {}),
      value: s.value.toString(),
      ...(s.chainId !== undefined ? {chainId: s.chainId} : {}),
      // The spender the review showed (checkPlan holds the plan's approvals to it, the pins to the TokenMessengerV2).
      ...(r.approvalSpender ? {approvalAddress: r.approvalSpender} : {}),
    };
  else return "a CCTP payment that isn't its burn";
  let intentId: string;
  try {
    intentId = solanaIntentId(src, dst, threshold, r.recipient, r.amountIn);
  } catch {
    return "the recipient isn't an address on the destination network";
  }
  const params: QuoteParams = {
    sourceChain: plan.fromChain,
    sourceToken: "USDC",
    destChain: plan.destChain,
    destToken: r.destToken,
    amountIn: r.amountIn.toString(),
    minAmountOut: r.minOut.toString(),
    destAddress: r.recipient,
    sender: r.refundAddress,
    dry: false,
    routeId: r.routeId!,
  };
  const quote: Quote = {
    provider: "cctp",
    routeId: r.routeId!,
    intentId,
    depositAddress: "",
    depositMemo: null,
    txRequest,
    sourceAmount: plan.sourceAmount.toString(),
    destAmount: plan.destAmount.toString(),
    minDestAmount: plan.minDestAmount.toString(),
    feeUsd: 0,
    etaSeconds: null,
    reliability: 1,
    validUntilMs: plan.validUntilMs,
  };
  let why: string | null;
  try {
    why = cctpVerifyQuote(params, quote);
  } catch {
    why = "the burn can't be read";
  }
  return why === null ? null : `the CCTP burn isn't the one you reviewed (${why.replace(/^cctp:\s*/, "")})`;
}

/**
 * A Nordstern plan beyond checkPlan and its pins (D72), or null: one network, one `IceCreamSwap()` call to the chain's
 * pinned router (from the package, never the API's word) and nothing typed or permitted; a token sale's approvals to
 * that router only (exactly the input or 0, checkPlan), a native sale none. Then the module's own reader of the packed
 * calldata header, `checkNordsternTransaction`, against the REVIEW — not the quote it came with: the reviewed input
 * token (the zero address for the native coin) and amount, the reviewed output token and recipient, a guarantee at or
 * above the reviewed minimum and exactly the plan's own `minDestAmount`, a value that is the input (native) or zero,
 * an executor that is not the router, a token of the swap or the recipient. No chain read here: the router's code hash,
 * the executor's code and the simulation are the module's, at the quote and again right before signing
 * (preflightDeposit), which the engine runs after this gate.
 */
export function nordsternProblem(plan: Swap2ExecutionPlan, r: ReviewedSwap): string | null {
  const id = evmChainId(plan.fromChain);
  const pin = id === null ? undefined : nordsternChain(id);
  if (id === null || !pin) return "a Nordstern swap on a network the app doesn't take one on";
  if (plan.destChain !== plan.fromChain || r.destChain !== r.fromChain) return "a Nordstern swap to another network";
  const s = plan.source;
  if (s.kind !== "call" || s.data === undefined) return "a payment Nordstern never makes";
  if (s.permit2Transfer !== undefined || plan.permits?.length) return "a signature Nordstern never asks for";
  for (const a of plan.approvals) if (!same(a.spender, pin.router)) return "an approval for a contract the app doesn't trust";
  if (!r.fromContract && plan.approvals.length) return "an approval on a native-coin sale";
  try {
    checkNordsternTransaction(
      {to: s.to, value: s.value, data: s.data},
      {
        chainId: id,
        tokenIn: r.fromContract ?? ZERO,
        tokenOut: r.destToken,
        amountIn: r.amountIn,
        recipient: r.recipient,
        slippageMinimum: r.minOut,
        floor: r.minOut,
        minToAmount: plan.minDestAmount,
      },
    );
  } catch (e) {
    return `the swap is not the reviewed one (${nordsternRefusalText(e)})`;
  }
  return null;
}

/** Never an "unlimited" allowance for a CoW order (D48): the SDK's own bound (below 2^255), never MAX_UINT-style. */
export const GPV2_ALLOWANCE_CEILING = 1n << 255n;

/** How far a CoW order's expiry may be (D48): the module's longest lifetime (1500 s) and the orderbook's 5-minute clock leeway. */
export const GPV2_MAX_LIFETIME_S = 1_800;

/**
 * A CoW plan beyond checkPlan (D48), or null. On a chain the app's CoW package serves:
 * - a token sale is a GPv2 order the SDK's own reader binds to the review (this owner's exact input of the reviewed
 *   token, at least the reviewed minimum of the reviewed token to the reviewed recipient, no fee, fill-or-kill, plain
 *   balances, GPv2Settlement on this chain) expiring within GPV2_MAX_LIFETIME_S, whose allowance goes only to the vault
 *   relayer — by approvals, or by at most one EIP-2612 permit for that token, at least the input, expiring with the order;
 * - a native sale is one eth-flow `createOrder` call (the package's pinned contract), sending exactly the input, for
 *   the reviewed token, recipient and at least the reviewed minimum, with no approval and no permit.
 */
export function gpv2Problem(plan: Swap2ExecutionPlan, r: ReviewedSwap, nowMs = Date.now()): string | null {
  const id = evmChainId(plan.fromChain);
  const deployment = id === null ? null : deploymentOf(COW_DEPLOYMENTS, id);
  if (id === null || !deployment) return "a CoW order on a network the app doesn't take one on";
  if (plan.destChain !== plan.fromChain || r.destChain !== r.fromChain) return "a CoW order to another network";
  const now = Math.floor(nowMs / 1000);
  const s = plan.source;
  for (const a of plan.approvals) {
    if (a.chainId !== undefined && a.chainId !== id) return "an approval on another network";
    if (!same(a.spender, GPV2_VAULT_RELAYER)) return "an approval for a contract the app doesn't trust";
  }
  if (s.kind === "typed-order") {
    if (!r.fromContract) return "an order signature on a native-coin sale";
    if (!isGpv2Order(s.typedData)) return "an order signature of another kind than a CoW order";
    let validTo: number;
    try {
      validTo = assertGpv2Order(s.typedData, GPV2_VAULT_RELAYER, {
        self: r.refundAddress,
        token: r.fromContract,
        amount: r.amountIn.toString(),
        chainId: id,
        recipient: r.recipient,
        destToken: r.destToken,
        minDest: r.minOut.toString(),
        now,
      }).validTo;
    } catch (e) {
      return `the order is not the reviewed swap (${e instanceof Error ? e.message : "unreadable"})`;
    }
    if (validTo > now + GPV2_MAX_LIFETIME_S) return "an order that stays open too long";
    const permits = plan.permits ?? [];
    if (permits.length > 1) return "more than one permit signature";
    for (const p of permits) {
      if (!same(p.token, r.fromContract)) return "a permit for another token";
      if (!same(p.spender, GPV2_VAULT_RELAYER)) return "a permit for a spender you didn't review";
      if (p.amount < r.amountIn) return "a permit for less than the swap";
      if (p.amount >= GPV2_ALLOWANCE_CEILING) return "a permit without a limit";
      if (p.deadline !== validTo) return "a permit that outlives the order";
      if (p.chainId !== undefined && p.chainId !== id) return "a permit on another network";
    }
    if (permits.length && plan.approvals.some((a) => a.amount !== 0n)) return "both an approval and a permit";
    return null;
  }
  if (s.kind !== "call") return "a payment CoW never makes";
  if (s.chainId !== undefined && s.chainId !== id) return "a transaction for another network";
  if (s.memo !== undefined || s.cellBody || s.permit2Transfer !== undefined) return "a payload this network doesn't carry";
  if (plan.approvals.length || plan.permits?.length) return "an approval on a native-coin sale";
  if (r.fromContract) return "a contract call where a CoW order was expected";
  if (!same(s.to, deployment.ethFlow)) return "a call to a contract the app doesn't trust";
  const call = s.data === undefined ? null : decodeEthFlowCall(s.data);
  if (!call || call.method !== "createOrder") return "a call that doesn't place a CoW order";
  const o = call.order;
  if (s.value !== r.amountIn || o.sellAmount !== r.amountIn.toString()) return "the order doesn't sell exactly the reviewed amount";
  if (!same(o.buyToken, r.destToken)) return "an order for another token";
  if (!same(o.receiver, r.recipient)) return "an order that pays someone else";
  if (decimalUint(o.buyAmount) === null || BigInt(o.buyAmount) < r.minOut) return "an order below the minimum you reviewed";
  if (o.validTo <= now || o.validTo > now + GPV2_MAX_LIFETIME_S) return "an order that stays open too long";
  return null;
}

/** How far a UniswapX order's deadline may be (D70): the module's own MAX_LIFETIME_S. */
export const UNISWAPX_MAX_LIFETIME_S = 600;
/** How far a Fusion order's expiry may be (D70): its auction (at most 15 min, the module's bound) and a minute after. */
export const FUSION_MAX_LIFETIME_S = 16 * 60;

/** A typed order's kind by its payload: a Permit2 witness order (UniswapX), a Limit Order Protocol order (1inch), or other. */
export function orderKindOf(typedData: string): "permit2" | "fusion" | "other" {
  try {
    const td = JSON.parse(typedData) as {primaryType?: unknown; domain?: {name?: unknown}};
    if (td.primaryType === "PermitWitnessTransferFrom") return "permit2";
    if (td.primaryType === "Order" && td.domain?.name === FUSION_DOMAIN_NAME) return "fusion";
  } catch {
    /* other */
  }
  return "other";
}

/** The Permit2 spender a witness order names (the reactor), or "". */
function witnessSpender(typedData: string): string {
  try {
    const m = (JSON.parse(typedData) as {message?: {spender?: unknown}}).message;
    return typeof m?.spender === "string" ? m.spender : "";
  } catch {
    return "";
  }
}

function permit2OrderWrite(plan: Swap2ExecutionPlan, typedData: string, r: Pick<ReviewedSwap, "fromContract" | "refundAddress"> | undefined): ArmedWrite {
  const chainId = evmChainId(plan.fromChain);
  if (!r?.fromContract || chainId === null) throw new SwapReviewMismatch("an order signature for a swap this page can't hold it to");
  return {
    kind: "permit2Order",
    typedData,
    expect: {chainId, token: r.fromContract, amount: plan.sourceAmount, spender: witnessSpender(typedData), self: r.refundAddress},
  };
}

/**
 * A UniswapX plan beyond checkPlan (D70), or null: on a chain the app's UniswapX package pins a reactor, a token sale
 * on one network, approved to canonical Permit2 only (any amount: other open orders share it, as the SDK asks), and
 * signed as one Permit2 witness order that the SDK's own readers hold to the review — Permit2's domain on this chain,
 * exactly the reviewed token and input, a reactor the package pins as spender, this account as swapper, the pinned
 * cosigner, one output of the reviewed token to the reviewed recipient whose floor is at least the reviewed minimum,
 * and a deadline at most UNISWAPX_MAX_LIFETIME_S away.
 */
export function uniswapXProblem(plan: Swap2ExecutionPlan, r: ReviewedSwap, nowMs = Date.now()): string | null {
  const id = evmChainId(plan.fromChain);
  const reactors = id === null ? undefined : UNISWAPX_REACTORS[id];
  if (id === null || !reactors) return "a UniswapX order on a network the app doesn't take one on";
  if (plan.destChain !== plan.fromChain || r.destChain !== r.fromChain) return "a UniswapX order to another network";
  for (const a of plan.approvals) {
    if (a.chainId !== undefined && a.chainId !== id) return "an approval on another network";
    if (!same(a.spender, PERMIT2_ADDRESS)) return "an approval for a contract the app doesn't trust";
  }
  const s = plan.source;
  if (s.kind !== "typed-order") return "a payment UniswapX never makes";
  if (!r.fromContract) return "an order signature on a native-coin sale";
  // Arc (D71): its coin counts 18 decimals natively and 6 as its ERC-20, so a zero-address output would be paid in the
  // wrong unit; the module refuses it (uniswapx 0.2.0), and so does this.
  if (uniswapXNativeOutputRefused(id, r.destToken) || uniswapXNativeOutputRefused(id, plan.destToken)) return "an order that pays a native coin UniswapX doesn't pay on this network";
  if (orderKindOf(s.typedData) !== "permit2") return "an order signature of another kind than a UniswapX order";
  const spender = witnessSpender(s.typedData);
  if (!uniswapXPermit2OrderSpenders(plan.fromChain).some((x) => same(x, spender))) return "an order for a contract the app doesn't trust";
  try {
    readPermit2WitnessOrder(s.typedData, {chainId: id, token: r.fromContract, amount: r.amountIn, spender, self: r.refundAddress, nowMs});
    const order = uniswapXOrderFromTypedData(s.typedData, id);
    const reactor = reactors[order.type];
    const cosigner = UNISWAPX_COSIGNERS[id];
    if (!reactor || !cosigner) return "a UniswapX order of a kind the app doesn't take on this network";
    checkUniswapXOrder(order, {
      chainId: id,
      reactor,
      cosigner,
      swapper: r.refundAddress,
      tokenIn: r.fromContract,
      amountIn: r.amountIn,
      tokenOut: r.destToken,
      recipient: r.recipient,
      minAmountOut: r.minOut,
      now: Math.floor(nowMs / 1000),
      maxLifetime: UNISWAPX_MAX_LIFETIME_S,
    });
  } catch (e) {
    return `the order is not the reviewed swap (${e instanceof Error ? e.message : "unreadable"})`;
  }
  return null;
}

const ZERO = "0x0000000000000000000000000000000000000000";

/**
 * A 1inch Fusion plan beyond checkPlan (D70), or null: a token sale on one network, approved to the chain's pinned
 * router only, signed as one Limit Order Protocol order on that router's domain ("1inch Aggregation Router" v6) with
 * the protocol's own Order type — this account as maker, exactly the reviewed token and input, the reviewed token as
 * taker asset (the chain's wrapped coin for a native payout, which the router unwraps: the unwrap bit set exactly
 * then), at least the reviewed minimum, an expiry at most FUSION_MAX_LIFETIME_S away, and only the maker traits the
 * module sets (the settlement's post-interaction and extension always on; no Permit2, pre-interaction, epoch or
 * allowed sender). Its receiver is the reviewed recipient (zero = the maker, when that is the recipient) or one of
 * the chain's pinned settlements; behind a settlement the payee is the extension's, which the signed payload doesn't
 * carry: the plan carries it beside the order (swap2-core 0.21 `typed-order.orderExtension`, D71), the salt commits to
 * it, and the module's own checkFusionOrder holds the whole order to the review again here. A plan without it is
 * refused. No native payout where the package lists no native coin (Arc: its gas coin is USDC, D71).
 */
export function fusionProblem(plan: Swap2ExecutionPlan, r: ReviewedSwap, nowMs = Date.now()): string | null {
  const id = evmChainId(plan.fromChain);
  const chain = id === null ? undefined : ONEINCH_CHAINS[id];
  const settlements = id === null ? undefined : FUSION_SETTLEMENTS[id];
  if (id === null || !chain || !settlements?.length) return "a 1inch order on a network the app doesn't take one on";
  if (plan.destChain !== plan.fromChain || r.destChain !== r.fromChain) return "a 1inch order to another network";
  for (const a of plan.approvals) {
    if (a.chainId !== undefined && a.chainId !== id) return "an approval on another network";
    if (!same(a.spender, chain.router)) return "an approval for a contract the app doesn't trust";
  }
  const s = plan.source;
  if (s.kind !== "typed-order") return "a payment 1inch Fusion never makes";
  if (!r.fromContract) return "an order signature on a native-coin sale";
  let td: Record<string, unknown>;
  try {
    td = JSON.parse(s.typedData) as Record<string, unknown>;
  } catch {
    return "the order to sign is malformed";
  }
  if (!plainObject(td) || !exactKeys(td, ["domain", "types", "primaryType", "message"])) return "the order to sign is malformed";
  const {domain, types, primaryType, message} = td;
  if (!plainObject(domain) || !exactKeys(domain, ["name", "version", "chainId", "verifyingContract"])) return "the order's domain is malformed";
  if (domain.name !== FUSION_DOMAIN_NAME || domain.version !== FUSION_DOMAIN_VERSION || domain.chainId !== id || !same(str(domain.verifyingContract), chain.router))
    return "an order for a contract the app doesn't trust";
  if (primaryType !== "Order" || !plainObject(types) || stableJson(types) !== stableJson(FUSION_ORDER_TYPES)) return "an order signature of another kind than a 1inch order";
  if (!plainObject(message) || !exactKeys(message, FUSION_ORDER_TYPES.Order.map((f) => f.name))) return "the order is malformed";
  const u = (k: string) => decimalUint(message[k]);
  const making = u("makingAmount"), taking = u("takingAmount"), traits = u("makerTraits"), salt = u("salt");
  if (making === null || taking === null || traits === null || salt === null) return "the order is malformed";
  if (!same(str(message.maker), r.refundAddress)) return "an order from another account";
  if (!same(str(message.makerAsset), r.fromContract) || making !== r.amountIn) return "the order doesn't sell exactly the reviewed amount";
  const nativeOut = same(r.destToken, ZERO);
  // Arc (D71): the router's wrapped coin is WUSDC (18 decimals) and the catalog lists no native coin, so no order may
  // pay "the native coin" there; the module refuses the request too.
  if (nativeOut && !oneInchNativeSwaps(id)) return "an order that pays a native coin this network's 1inch doesn't trade";
  if (!same(str(message.takerAsset), nativeOut ? chain.wrappedNative : r.destToken)) return "an order for another token";
  if (taking < r.minOut) return "an order below the minimum you reviewed";
  const receiver = str(message.receiver) ?? "";
  const toRecipient = same(receiver, r.recipient) || (same(receiver, ZERO) && same(r.recipient, r.refundAddress));
  if (!toRecipient && !settlements.some((x) => same(x, receiver))) return "an order that pays someone else";
  // The module's own trait rules (checkFusionOrder): only the bits it sets, the settlement always runs (post-interaction
  // with an extension the salt commits to), and the router unwraps exactly when the payout is the native coin.
  const flag = (n: bigint) => 1n << n;
  const field = (f: {from: bigint; bits: bigint}) => (traits >> f.from) & ((1n << f.bits) - 1n);
  const known =
    flag(MAKER_TRAITS.noPartialFills) |
    flag(MAKER_TRAITS.allowMultipleFills) |
    flag(MAKER_TRAITS.postInteraction) |
    flag(MAKER_TRAITS.hasExtension) |
    flag(MAKER_TRAITS.unwrapWeth) |
    (((1n << MAKER_TRAITS.expiration.bits) - 1n) << MAKER_TRAITS.expiration.from) |
    (((1n << MAKER_TRAITS.nonceOrEpoch.bits) - 1n) << MAKER_TRAITS.nonceOrEpoch.from);
  if (traits & ~known) return "an order with an option the app doesn't take";
  if (!(traits & flag(MAKER_TRAITS.postInteraction)) || !(traits & flag(MAKER_TRAITS.hasExtension)) || (salt & ((1n << 160n) - 1n)) === 0n)
    return "an order that doesn't run its settlement";
  if (Boolean(traits & flag(MAKER_TRAITS.unwrapWeth)) !== nativeOut) return nativeOut ? "an order that doesn't pay the native coin you reviewed" : "an order that unwraps a token you didn't ask for";
  const expiry = Number(field(MAKER_TRAITS.expiration));
  const now = Math.floor(nowMs / 1000);
  if (!expiry || expiry <= now || expiry > now + FUSION_MAX_LIFETIME_S) return "an order that stays open too long";
  // The payee behind a settlement is the extension's: the plan carries the build's extension (swap2-core 0.21), the
  // salt commits to it, and the module's own reader holds the whole order to the review — receiver, minimum, no extra
  // call. Without it the order's payee can't be read, so it is refused.
  const extension = s.orderExtension;
  if (!extension) return "the order's terms aren't known to this page";
  try {
    checkFusionOrder(
      {
        salt,
        maker: str(message.maker)!,
        receiver,
        makerAsset: str(message.makerAsset)!,
        takerAsset: str(message.takerAsset)!,
        makingAmount: making,
        takingAmount: taking,
        makerTraits: traits,
      },
      extension,
      {
        chainId: id,
        router: chain.router,
        settlements,
        wrappedNative: chain.wrappedNative,
        maker: r.refundAddress,
        tokenIn: r.fromContract,
        tokenOut: r.destToken,
        amountIn: r.amountIn,
        receiver: r.recipient,
        minAmountOut: r.minOut,
        now,
        maxLifetime: FUSION_MAX_LIFETIME_S,
      },
    );
  } catch (e) {
    return `the order is not the reviewed swap (${e instanceof Error ? e.message : "unreadable"})`;
  }
  return null;
}

/** transfer(to, amount) calldata, decoded, or null. */
function readTransfer(data: string): {to: string; amount: bigint} | null {
  if (!data.toLowerCase().startsWith("0xa9059cbb")) return null;
  try {
    const d = decodeFunctionData({abi: erc20Abi, data: data as `0x${string}`});
    if (d.functionName !== "transfer") return null;
    const [to, amount] = d.args;
    return {to, amount};
  } catch {
    return null;
  }
}

interface Armed {
  writes: {w: ArmedWrite; used: boolean}[];
  revokes: Revoke[];
  until: number;
}

/**
 * This execution's gate on `chain`. `arm` from reviewExecution (or the claim preview); every write consumes one
 * armed entry; `recordGrant` after an approve(>0) may have landed, so its revoke (approve 0) becomes allowed;
 * `recordSignature` after the wallet signed the armed Permit2 permit: the only bytes the armed swap call may then carry
 * after its data (D38).
 */
export function createSwapGate(chain: string, onSign?: (kind: "gpv2Permit" | "gpv2Order" | "revoke") => void) {
  let armed: Armed | null = null;
  /** token|spender → the largest allowance this execution sent the wallet to grant. */
  const grants = new Map<string, bigint>();
  /** The armed Permit2 permit was consumed and its signature not recorded yet. */
  let awaitingSignature = false;
  /** What the wallet returned for this arm's Permit2 permit. */
  let permitSignature: string | undefined;
  /** This arm's CoW permit went to the wallet (D48): its order may now carry the appData that holds it. */
  let gpv2Permitted = false;
  const key = (token: string, spender: string) => `${token.toLowerCase()}|${spender.toLowerCase()}`;
  return {
    chain,
    arm(writes: readonly ArmedWrite[], revokes: readonly Revoke[] = [], now = Date.now()): void {
      armed = {writes: writes.map((w) => ({w, used: false})), revokes: [...revokes], until: now + ARM_TTL_MS};
      // A re-armed plan (the engine's re-quote pass) carries a new permit: the old signature spends nothing here.
      awaitingSignature = false;
      permitSignature = undefined;
      gpv2Permitted = false;
    },
    disarm(): void {
      armed = null;
      awaitingSignature = false;
      permitSignature = undefined;
      gpv2Permitted = false;
    },
    /** Port of mobile consumeSwapWrite without the kit `revoke` intent. */
    consume(intent: WriteIntent, now = Date.now()): boolean {
      const a = armed;
      if (!a || intent.chain !== chain) return false;
      // The engine's cleanup: approve(spender, 0) on an allowance this run granted — allowed until disarm (no TTL).
      if (
        a.revokes.some(
          (x) => grants.has(key(x.token, x.spender)) && matches({kind: "call", to: x.token, data: approveData(x.spender, 0n), value: 0n}, intent.method, intent.raw),
        )
      ) {
        // The wallet is about to show approve(0): the progress sheet says why, not "Confirm the transaction".
        onSign?.("revoke");
        return true;
      }
      // A CoW order's restore (D48): approve(spender, n) below what this run granted on that token — it only lowers it.
      if (intent.method === "sendTransaction") {
        const r = (intent.raw && typeof intent.raw === "object" ? intent.raw : {}) as Record<string, unknown>;
        const ap = readApprove(r.data);
        const granted = ap && typeof r.to === "string" ? grants.get(key(r.to, ap.spender)) : undefined;
        if (
          ap &&
          granted !== undefined &&
          ap.amount < granted &&
          toBig(r.value) === 0n &&
          a.revokes.some((x) => x.lower && same(x.token, String(r.to)) && same(x.spender, ap.spender) && (x.restoreTo === undefined || x.restoreTo === ap.amount)) &&
          matches({kind: "call", to: String(r.to), data: approveData(ap.spender, ap.amount), value: 0n}, intent.method, intent.raw)
        ) {
          onSign?.("revoke");
          return true;
        }
      }
      if (a.until < now) {
        for (const e of a.writes) e.used = true;
        return false;
      }
      const hit = a.writes.find((e) => !e.used && matches(e.w, intent.method, intent.raw, permitSignature, gpv2Permitted, now));
      if (!hit) {
        // One stray write disarms the rest (revokes stay possible).
        for (const e of a.writes) e.used = true;
        return false;
      }
      hit.used = true;
      if (hit.w.kind === "permit2") awaitingSignature = true;
      if (hit.w.kind === "gpv2Permit") gpv2Permitted = true;
      // The wallet is about to be asked for a CoW signature: the engine names no phase for it, the progress sheet needs one.
      if (hit.w.kind === "gpv2Permit" || hit.w.kind === "gpv2Order") onSign?.(hit.w.kind);
      return true;
    },
    /**
     * The wallet's answer to a signTypedData the gate let through: kept only when that write was this arm's Permit2
     * permit (once), as the signature its armed swap call must carry. Anything else is ignored.
     */
    recordSignature(signature: unknown): void {
      if (!awaitingSignature) return;
      awaitingSignature = false;
      if (typeof signature === "string") permitSignature = signature;
    },
    /** An approve(token → spender, > 0) went to the wallet and may have landed: its revoke is now allowed. */
    recordGrant(token: string, spender: string, amount = 0n): void {
      const k = key(token, spender);
      const had = grants.get(k);
      grants.set(k, had === undefined || amount > had ? amount : had);
    },
    /** Armed writes not consumed yet (tests, diagnostics). */
    remaining(): number {
      return armed ? armed.writes.filter((e) => !e.used).length : 0;
    },
  };
}

/** One execution's gate (createSwapGate). */
export type SwapGate = ReturnType<typeof createSwapGate>;

/**
 * Network-fee ceilings per non-EVM family, native base units (mobile lib/send/gate.ts FEE_CEILING) — generous; a
 * real fee under normal load is far below. Solana's is enforced by the SDK account; EVM has none (the wallet sets gas).
 */
export const FEE_CEILING: Readonly<Partial<Record<ChainFamily, bigint>>> = {
  solana: 50_000_000n, // 0.05 SOL
  ton: 500_000_000n, // 0.5 TON
  tron: 60_000_000n, // 60 TRX (TRC-20 energy burn)
  btc: 200_000n, // 200k sats
  near: 100_000_000_000_000_000_000_000n, // 0.1 NEAR
  zcash: 1_000_000n, // 0.01 ZEC
};

/**
 * The review's fee budget. Non-EVM: the family ceilings. EVM natives differ per chain, so the cap is a USD budget
 * at the native's price (Ethereum $80, elsewhere $20); unpriced ETH chains fall back to 0.03 ETH on L1 / 0.005 ETH
 * on L2s. Another unpriced native gets none: the review blocks Confirm (on the web the EVM figure is advisory —
 * the wallet picks the gas).
 */
export function swapFeeCap(
  family: ChainFamily,
  opts: {chainId?: number; nativeSymbol: string; decimals: number; nativePriceUsd?: number},
): bigint | undefined {
  if (family !== "evm") return FEE_CEILING[family];
  const l1 = opts.chainId === 1;
  if (opts.nativePriceUsd && opts.nativePriceUsd > 0) {
    const coins = (l1 ? 80 : 20) / opts.nativePriceUsd;
    return BigInt(Math.ceil(coins * 1e6)) * 10n ** BigInt(Math.max(0, opts.decimals - 6));
  }
  if (opts.nativeSymbol === "ETH") return (l1 ? 30n : 5n) * 10n ** BigInt(opts.decimals - 3);
  return undefined;
}

/** Why an EVM swap with no fee budget (unpriced native) isn't signed — the review's Confirm block. */
export const uncappedFeeText = (nativeSymbol: string): string =>
  `Couldn't price ${nativeSymbol} to cap the network fee, so the swap can't be signed. Try again in a moment.`;
