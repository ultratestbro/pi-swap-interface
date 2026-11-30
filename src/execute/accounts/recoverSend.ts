/**
 * A swap call the wallet broadcast but answered with an error instead of its hash (D62; seen 2026-11-30: a wallet's
 * in-app browser sent 87 USDT through USDT0 and the page got an error, so the swap read "Check your wallet" with no
 * hash to follow). Before giving up, the page looks for that exact transaction on chain by the account's nonce:
 *
 * - `nonceBefore` is the account's mined nonce read just before the wallet was asked; the transaction can only have
 *   one of the next few nonces (another of the wallet's own may be queued ahead of it).
 * - Polled every `pollMs` for `budgetMs`: once the mined nonce passes `nonceBefore`, each new nonce's block is found
 *   by a binary search on `getTransactionCount` at a block, that block read with its transactions, and the
 *   account's transaction with that nonce compared with what was asked: the same target, calldata and value.
 * - Only an exact match is adopted: its hash goes back to the engine as if the wallet had returned it (it then waits
 *   for its receipt and tracks the swap as usual). Anything else — no mined nonce in time, another transaction, a
 *   read that fails — returns null, and the swap stays "Check your wallet" (maybe sent, D57). Nothing is ever sent.
 */
import type {Address, Hex} from "viem";

/** The reads this needs (a viem PublicClient has them). */
export interface NonceReads {
  getTransactionCount(args: {address: Address; blockNumber?: bigint; blockTag?: "latest"}): Promise<number>;
  getBlockNumber(): Promise<bigint>;
  getBlock(args: {blockNumber: bigint; includeTransactions: true}): Promise<{
    transactions: readonly {hash: Hex; from: Address; nonce: number; to: Address | null; input: Hex; value: bigint}[];
  }>;
}

/** What the wallet was asked to send. */
export interface AskedTx {
  to: string;
  data?: string;
  value: bigint;
}

/** How long the page looks: an Ethereum block is 12 s, and a wallet's broadcast lands in the next few. */
export const RECOVER_BUDGET_MS = 90_000;
export const RECOVER_POLL_MS = 4_000;
/** At most this many of the account's nonces after `nonceBefore` are read (its own queued transactions first). */
const MAX_NONCES = 4;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: string | null | undefined, b: string | null | undefined) => (a ?? "").toLowerCase() === (b ?? "").toLowerCase();

/** The first block in [lo, hi] whose mined nonce is past `nonce` (the block that mined it), or null. */
async function blockOfNonce(reads: NonceReads, owner: Address, nonce: number, lo: bigint, hi: bigint): Promise<bigint | null> {
  if ((await reads.getTransactionCount({address: owner, blockNumber: hi})) <= nonce) return null;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if ((await reads.getTransactionCount({address: owner, blockNumber: mid})) > nonce) hi = mid;
    else lo = mid + 1n;
  }
  return lo;
}

/** The asked transaction's hash once it is mined, or null (see the file's comment). Never throws. */
export async function recoverSentTx(
  reads: NonceReads,
  owner: Address,
  asked: AskedTx,
  before: {nonce: number; block: bigint},
  opts: {budgetMs?: number; pollMs?: number; now?: () => number} = {},
): Promise<Hex | null> {
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? RECOVER_BUDGET_MS);
  const data = (asked.data ?? "0x").toLowerCase();
  let checked = before.nonce;
  try {
    for (;;) {
      const mined = await reads.getTransactionCount({address: owner, blockTag: "latest"});
      const head = await reads.getBlockNumber();
      for (; checked < mined && checked < before.nonce + MAX_NONCES; checked++) {
        const block = await blockOfNonce(reads, owner, checked, before.block, head);
        if (block === null) break;
        const {transactions} = await reads.getBlock({blockNumber: block, includeTransactions: true});
        const tx = transactions.find((t) => same(t.from, owner) && t.nonce === checked);
        if (tx && same(tx.to, asked.to) && tx.input.toLowerCase() === data && tx.value === asked.value) return tx.hash;
      }
      if (checked >= before.nonce + MAX_NONCES || now() + (opts.pollMs ?? RECOVER_POLL_MS) > deadline) return null;
      await sleep(opts.pollMs ?? RECOVER_POLL_MS);
    }
  } catch {
    return null;
  }
}
