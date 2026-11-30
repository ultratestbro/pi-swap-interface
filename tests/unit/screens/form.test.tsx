// The form hook: MAX's gas reserve per gas token, pinning the pair on the first edit, reading a paste.
import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {act, renderHook} from "@testing-library/react";
import type {ReactNode} from "react";
import {beforeEach, describe, expect, it} from "vitest";
import {PortsProvider, resetSlippageMemory} from "../../../src/config";
import type {SwapTokensState} from "../../../src/contracts/ports";
import {DEMO_EVM_ADDRESS, demoPorts, demoSwapTokens} from "../../../src/mocks";
import {TOKEN_BY_KEY} from "../../../src/catalog";
import {formatUnits, maxSwappable} from "../../../src/swap";
import {reserveFor, useSwapForm} from "../../../src/screens/form/useSwapForm";

const tok = (key: string) => {
  const t = TOKEN_BY_KEY.get(key);
  if (!t) throw new Error(`no token ${key}`);
  return t;
};

describe("reserveFor (MAX on a gas token)", () => {
  it("Arc USDC: the reserve is in the token's 6 decimals, so MAX leaves 0.05 USDC instead of 0", () => {
    const arc = tok("arc:0x3600000000000000000000000000000000000000");
    expect(arc.decimals).toBe(6);
    expect(reserveFor(arc)).toBe(50_000n);
    const balance = 1_000_000_000n; // 1000 USDC
    expect(formatUnits(maxSwappable(balance, arc.gasToken, reserveFor(arc)), arc.decimals)).toBe("999.95");
  });

  it("Celo CELO (18/18) and a native coin keep their reserve; a plain token keeps none", () => {
    const celo = tok("celo:0x471ece3750da237f93b8e339c536989b8978a438");
    expect(reserveFor(celo)).toBe(100_000_000_000_000_000n); // 0.1 CELO
    expect(reserveFor(tok("arbitrum:native"))).toBe(400_000_000_000_000n); // 0.0004 ETH
    expect(reserveFor(tok("arbitrum:0xaf88d065e77c8cc2239327c5edb3a432268e5831"))).toBe(0n);
  });
});

describe("useSwapForm", () => {
  const wrapper = ({children}: {children: ReactNode}) => (
    <QueryClientProvider client={new QueryClient()}>
      <PortsProvider ports={demoPorts}>{children}</PortsProvider>
    </QueryClientProvider>
  );
  const all = demoSwapTokens({evm: DEMO_EVM_ADDRESS});
  /** A balances-still-streaming state whose held-first order puts `first` on top. */
  const streaming = (first: string): SwapTokensState => {
    const lead = all.find((t) => t.key === first)!;
    const pay = [lead, ...all.filter((t) => t.payMode !== "none" && t.key !== first)];
    return {all, pay, receive: all, byKey: new Map(all.map((t) => [t.key, t])), prices: {}, loading: true, refresh: () => {}};
  };
  const ARB_USDC = "arbitrum:0xaf88d065e77c8cc2239327c5edb3a432268e5831";
  const ARB_ETH = "arbitrum:native";

  it("the first edit pins the pair: a balance that lands later can't swap the token under a typed amount", () => {
    const {result, rerender} = renderHook(({t}) => useSwapForm(t, {amount: ""}, true), {wrapper, initialProps: {t: streaming(ARB_USDC)}});
    expect(result.current.pair?.pay).toBe(ARB_USDC);
    act(() => result.current.setAmount("100"));
    rerender({t: streaming(ARB_ETH)});
    expect(result.current.pair?.pay).toBe(ARB_USDC);
    expect(result.current.text).toBe("100");
  });

  it("a native MAX leaves room for the chosen route's fee on top (Stargate); a token's MAX doesn't change", () => {
    const fee = 849_782_096_747_417n;
    const eth = all.find((t) => t.key === ARB_ETH)!;
    const plain = renderHook(() => useSwapForm(streaming(ARB_ETH), {amount: ""}, true), {wrapper});
    act(() => plain.result.current.max());
    const withFee = renderHook(() => useSwapForm(streaming(ARB_ETH), {amount: ""}, true), {wrapper});
    act(() => withFee.result.current.max(fee));
    const gasMax = maxSwappable(BigInt(eth.amount), eth.gasToken, reserveFor(eth));
    expect(BigInt(eth.amount)).toBeGreaterThan(fee);
    // Both trimmed the same way (rounded down, never more than the room left).
    expect(Number(withFee.result.current.text)).toBeLessThanOrEqual(Number(formatUnits(gasMax - fee, eth.decimals)));
    expect(Number(plain.result.current.text) - Number(withFee.result.current.text)).toBeGreaterThanOrEqual(Number(formatUnits(fee, 18)) - 1e-6);
    // A token source: the fee comes out of the native balance, not the token's.
    const usdc = renderHook(() => useSwapForm(streaming(ARB_USDC), {amount: ""}, true), {wrapper});
    act(() => usdc.result.current.max(fee));
    const usdcTok = all.find((t) => t.key === ARB_USDC)!;
    expect(usdc.result.current.text).toBe(formatUnits(BigInt(usdcTok.amount), usdcTok.decimals));
  });

  it("without an edit the opening pair still follows the balances while they stream (control)", () => {
    const {result, rerender} = renderHook(({t}) => useSwapForm(t, {amount: ""}, true), {wrapper, initialProps: {t: streaming(ARB_USDC)}});
    rerender({t: streaming(ARB_ETH)});
    expect(result.current.pair?.pay).toBe(ARB_ETH);
  });

  describe("slippage per pair (D58)", () => {
    beforeEach(() => {
      localStorage.clear();
      resetSlippageMemory();
    });
    const ARB_USDT0 = "arbitrum:0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9";

    it("a pair keeps its custom slippage; another pair starts on Auto; picking the pair again (either way) restores it", () => {
      const {result} = renderHook(() => useSwapForm(streaming(ARB_USDC), {amount: ""}, true), {wrapper});
      act(() => result.current.setPair({pay: ARB_USDC, receive: ARB_ETH}));
      expect(result.current.slippage).toBeNull();
      act(() => result.current.setSlippage(1));
      expect(result.current.slippageBps).toBe(1);
      act(() => result.current.setPair({pay: ARB_USDC, receive: ARB_USDT0}));
      expect(result.current.to?.key).toBe(ARB_USDT0);
      expect(result.current.slippage).toBeNull();
      expect(result.current.slippageBps).toBe(result.current.autoBps);
      act(() => result.current.setPair({pay: ARB_USDC, receive: ARB_ETH}));
      expect(result.current.slippage).toBe(1);
      act(() => result.current.flip());
      expect(result.current.slippage).toBe(1);
    });

    it("a new page opens the pair on what was chosen for it; Auto again forgets it", () => {
      const first = renderHook(() => useSwapForm(streaming(ARB_USDC), {amount: ""}, true), {wrapper});
      act(() => first.result.current.setPair({pay: ARB_USDC, receive: ARB_ETH}));
      act(() => first.result.current.setSlippage(30));
      resetSlippageMemory();
      const again = renderHook(() => useSwapForm(streaming(ARB_USDC), {amount: ""}, true), {wrapper});
      act(() => again.result.current.setPair({pay: ARB_USDC, receive: ARB_ETH}));
      expect(again.result.current.slippageBps).toBe(30);
      act(() => again.result.current.setSlippage(null));
      expect(again.result.current.slippage).toBeNull();
      resetSlippageMemory();
      const third = renderHook(() => useSwapForm(streaming(ARB_USDC), {amount: ""}, true), {wrapper});
      act(() => third.result.current.setPair({pay: ARB_USDC, receive: ARB_ETH}));
      expect(third.result.current.slippage).toBeNull();
    });
  });

  it("a pasted '1,234.56' is 1234.56; an ambiguous one is refused with a note and the field keeps its value", () => {
    const {result} = renderHook(() => useSwapForm(streaming(ARB_USDC), {amount: "5"}, true), {wrapper});
    act(() => result.current.pasteAmount("1,234.56"));
    expect(result.current.text).toBe("1234.56");
    expect(result.current.pasteNote).toBeNull();
    act(() => result.current.pasteAmount("1,000"));
    expect(result.current.text).toBe("1234.56");
    expect(result.current.pasteNote).toMatch(/Is that 1000 or 1.000/);
    act(() => result.current.setAmount("2"));
    expect(result.current.pasteNote).toBeNull();
  });
});
