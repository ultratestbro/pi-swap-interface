// D62: a swap call the wallet broadcast but answered with an error — found on chain by the account's nonce.
import {describe, expect, it} from "vitest";
import type {Address, Hex} from "viem";
import {recoverSentTx, type NonceReads} from "../../../src/execute/accounts/recoverSend";

const ME = "0x765108dF3d7c13477cc2F2531A915b97922096C2" as Address;
const TO = "0x1F748c76dE468e9D11bd340fA9D5CBADf315dFB0";
const DATA = "0xc7c7f5b3" + "00".repeat(32);
const asked = {to: TO, data: DATA, value: 0n};
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}` as Hex;

/** A chain where the account's nonce `n` is mined in block `minedAt[n]`, by the transactions given. */
function chain(o: {minedAt: Record<number, bigint>; txs: Record<number, {to: string; input: string; value: bigint}>; head: bigint; base: number}) {
  const calls = {count: 0, blocks: [] as bigint[]};
  const minedBy = (block: bigint) => o.base + Object.values(o.minedAt).filter((b) => b <= block).length;
  const reads: NonceReads = {
    getTransactionCount: async ({blockNumber}) => {
      calls.count++;
      return minedBy(blockNumber ?? o.head);
    },
    getBlockNumber: async () => o.head,
    getBlock: async ({blockNumber}) => {
      calls.blocks.push(blockNumber);
      const txs = Object.entries(o.minedAt)
        .filter(([, b]) => b === blockNumber)
        .map(([n]) => ({hash: hash(Number(n)), from: ME, nonce: Number(n), to: o.txs[Number(n)]!.to as Address, input: o.txs[Number(n)]!.input as Hex, value: o.txs[Number(n)]!.value}));
      return {transactions: [{hash: hash(999), from: TO as Address, nonce: 7, to: ME, input: "0x" as Hex, value: 0n}, ...txs]};
    },
  };
  return {reads, calls};
}

describe("recoverSentTx (D62)", () => {
  it("finds the exact call mined with the next nonce, by a binary search for its block", async () => {
    const {reads, calls} = chain({minedAt: {5: 1037n}, txs: {5: {to: TO.toLowerCase(), input: DATA, value: 0n}}, head: 1100n, base: 5});
    expect(await recoverSentTx(reads, ME, asked, {nonce: 5, block: 1000n}, {pollMs: 1})).toBe(hash(5));
    expect(calls.blocks).toEqual([1037n]);
    expect(calls.count).toBeLessThan(12);
  });

  it("skips the wallet's own transaction queued ahead of it", async () => {
    const {reads} = chain({minedAt: {5: 1002n, 6: 1003n}, txs: {5: {to: ME, input: "0x", value: 1n}, 6: {to: TO, input: DATA, value: 0n}}, head: 1010n, base: 5});
    expect(await recoverSentTx(reads, ME, asked, {nonce: 5, block: 1000n}, {pollMs: 1})).toBe(hash(6));
  });

  it("adopts nothing else: other calldata, another target or value, or no mined nonce in time", async () => {
    for (const tx of [{to: TO, input: DATA.slice(0, -2) + "01", value: 0n}, {to: ME, input: DATA, value: 0n}, {to: TO, input: DATA, value: 1n}]) {
      const {reads} = chain({minedAt: {5: 1001n}, txs: {5: tx}, head: 1001n, base: 5});
      expect(await recoverSentTx(reads, ME, asked, {nonce: 5, block: 1000n}, {pollMs: 1, budgetMs: 5})).toBeNull();
    }
    const {reads} = chain({minedAt: {}, txs: {}, head: 1001n, base: 5});
    let t = 0;
    expect(await recoverSentTx(reads, ME, asked, {nonce: 5, block: 1000n}, {pollMs: 1, budgetMs: 10, now: () => (t += 4)})).toBeNull();
  });

  it("a read that fails gives up quietly (the swap stays maybe sent)", async () => {
    const reads = {getTransactionCount: async () => Promise.reject(new Error("rpc down")), getBlockNumber: async () => 1n, getBlock: async () => ({transactions: []})} as unknown as NonceReads;
    expect(await recoverSentTx(reads, ME, asked, {nonce: 5, block: 1000n}, {pollMs: 1})).toBeNull();
  });
});
