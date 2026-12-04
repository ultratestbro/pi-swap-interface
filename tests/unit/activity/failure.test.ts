// Why a swap failed (the outcome report's `cause`): out of gas when the reverted source transaction used ≥ 95% of its
// gas limit (two KyberSwap swaps, 2026-12-04: 97% and 96%), reverted otherwise, cancelled in the wallet, or the
// venue's failure. Every RPC is faked here.
import {afterEach, describe, expect, it, vi} from "vitest";
import type {SwapRecord} from "../../../src/contracts/activity";

const rpc = vi.hoisted(() => ({
  gasUsed: 0n,
  gas: 0n,
  fail: false,
  chains: [] as number[],
}));

vi.mock("../../../src/catalog", async (orig) => ({
  ...(await orig<typeof import("../../../src/catalog")>()),
  publicClient: (chainId: number) => {
    rpc.chains.push(chainId);
    return {
      getTransactionReceipt: async () => {
        if (rpc.fail) throw new Error("rpc down");
        return {status: "reverted", gasUsed: rpc.gasUsed};
      },
      getTransaction: async () => ({gas: rpc.gas}),
    };
  },
}));

import {newRecord, SOURCE_CANCELLED_TEXT, SOURCE_REVERTED_TEXT} from "../../../src/activity";
import {gasShare, readFailure} from "../../../src/activity/failure";

const ME = "0x8ba1f109551bD432803012645Ac136ddd64DBA72";

const rec = (over: Partial<SwapRecord> = {}): SwapRecord => ({
  ...newRecord({
    id: "awk1.kyberswap.k1.0xsrc",
    accountId: `evm:${ME}`,
    provider: "kyberswap",
    from: {caip2: "eip155:1", chain: "ethereum", symbol: "WETH", decimals: 18, key: "ethereum:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"},
    to: {caip2: "eip155:1", chain: "ethereum", symbol: "USDC", decimals: 6, key: "ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"},
    amountIn: 19n * 10n ** 18n,
    expectedOut: 29_391_540_358n,
    minOut: 29_365_093_848n,
    recipient: ME,
    hash: "0xsrc",
  }),
  ...over,
});
const reverted = (over: Partial<SwapRecord> = {}) => rec({status: "failed", error: SOURCE_REVERTED_TEXT, ...over});

afterEach(() => {
  rpc.gasUsed = 0n;
  rpc.gas = 0n;
  rpc.fail = false;
  rpc.chains = [];
});

describe("readFailure", () => {
  it("a revert at its gas limit is out of gas, with the share used (the two KyberSwap swaps)", async () => {
    rpc.gasUsed = 1_152_501n;
    rpc.gas = 1_187_136n;
    expect(await readFailure(reverted())).toEqual({cause: "out_of_gas", gasPct: 97});
    rpc.gasUsed = 2_762_524n;
    rpc.gas = 2_882_809n;
    expect(await readFailure(reverted())).toEqual({cause: "out_of_gas", gasPct: 95});
    expect(rpc.chains).toEqual([1, 1]);
  });

  it("a revert with gas to spare is a plain revert; an unreadable one too, without the share", async () => {
    rpc.gasUsed = 300_000n;
    rpc.gas = 1_000_000n;
    expect(await readFailure(reverted())).toEqual({cause: "reverted", gasPct: 30});
    rpc.fail = true;
    expect(await readFailure(reverted())).toEqual({cause: "reverted"});
    expect(await readFailure(reverted({sourceHash: undefined}))).toEqual({cause: "reverted"});
  });

  it("a revert on a network whose gas isn't read here: reverted, nothing asked", async () => {
    const tron = reverted({fromChain: "tron:728126428"});
    expect(await readFailure(tron)).toEqual({cause: "reverted"});
    expect(rpc.chains).toEqual([]);
  });

  it("cancelled in the wallet; the venue's failure; nothing for a record that didn't fail", async () => {
    expect(await readFailure(rec({status: "cancelled", error: SOURCE_CANCELLED_TEXT}))).toEqual({cause: "cancelled"});
    for (const status of ["failed", "expired", "cancelled"] as const) expect(await readFailure(rec({status}))).toEqual({cause: "venue"});
    for (const status of ["completed", "refunded", "not-sent", "pending"] as const) expect(await readFailure(rec({status}))).toBeNull();
    expect(rpc.chains).toEqual([]);
  });

  it("gasShare: whole percent, rounded down, at most 100; none without a limit", () => {
    expect(gasShare(1_152_501n, 1_187_136n)).toBe(97);
    expect(gasShare(5n, 4n)).toBe(100);
    expect(gasShare(1n, 0n)).toBeNull();
  });
});
