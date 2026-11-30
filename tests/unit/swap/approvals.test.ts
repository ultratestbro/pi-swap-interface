import {describe, expect, it} from "vitest";
import {approvalInPlace, approvalPolicy, approvalSkipped} from "../../../src/swap/approvals";
import {APPROVE_GAS, gasPricer, routeGasExpected, routeGasUnits} from "../../../src/swap/gas";
import {toRouteView} from "../../../src/swap/routes";
import {routeMeta} from "../../../src/screens/routelist/RouteRow";
import {toWebRoute} from "../../../src/swap/webRoute";

const FROM = {family: "evm" as const, contract: "0xFold", caip2: "eip155:1"};
const ON = {reuse: true, keepUnspent: false};
const SPENDER = "0xE41C72aAbB45126000000000000000000000000";
const at = (amount: bigint) => new Map([[SPENDER.toLowerCase(), amount]]);
const inPlace = (provider: string, allowance: Map<string, bigint>, o: Partial<Parameters<typeof approvalInPlace>[0]> = {}) =>
  approvalInPlace({provider, spender: SPENDER, allowances: allowance, amountIn: 100n, from: FROM, settings: ON, ...o});

describe("approvalInPlace (D55): what a route will ask for, from the allowance read for the round", () => {
  it("an allowance covering the input through a reuse venue: in place", () => {
    expect(inPlace("fynd", at(500n))).toBe(true);
    expect(inPlace("uniswap", at(100n))).toBe(true);
  });
  it("exactly the input: in place through any venue; above it only through a reuse venue, with reuse on", () => {
    expect(inPlace("lifi", at(100n))).toBe(true);
    expect(inPlace("lifi", at(500n))).toBe(false);
    expect(inPlace("fynd", at(500n), {settings: {reuse: false, keepUnspent: false}})).toBe(false);
  });
  it("below the input, unknown, another spender, CoW and 0x's Permit2: the approval stays", () => {
    expect(inPlace("fynd", at(99n))).toBe(false);
    expect(inPlace("fynd", new Map())).toBe(false);
    expect(inPlace("fynd", at(500n), {spender: "0xother"})).toBe(false);
    expect(inPlace("fynd", at(500n), {spender: null})).toBe(false);
    expect(inPlace("cow", at(100n))).toBe(false);
    expect(inPlace("zeroex", at(100n))).toBe(false);
  });
  it("a venue held to exact approvals here (KyberSwap's owner-managed routers) is in place only at exactly the input", () => {
    const held = {exactAllowanceOnly: () => true};
    expect(inPlace("kyberswap", at(500n), {venue: held})).toBe(false);
    expect(inPlace("kyberswap", at(100n), {venue: held})).toBe(true);
    expect(inPlace("kyberswap", at(500n), {venue: {exactAllowanceOnly: () => false}})).toBe(true);
  });
  it("agrees with the execution's policy", () => {
    expect(approvalPolicy(ON, "fynd", FROM).reuseAllowance).toBe(true);
    expect(approvalSkipped(500n, 100n, true)).toBe(true);
  });
});

describe("a route whose approval is in place: no approval gas, \"approved\" on the row", () => {
  const q = {provider: "fynd", txRequest: {gasLimit: "300000", approvalAddress: SPENDER, to: SPENDER}, gasEstimate: "150000", gasEstimateSource: "venue" as const};
  it("neither gas figure counts the approval", () => {
    expect(routeGasExpected(q, true, true)).toBe(150_000n);
    expect(routeGasExpected(q, true)).toBe(150_000n + APPROVE_GAS);
    expect(routeGasUnits(q, true, true)).toBe(300_000n);
    expect(routeGasUnits(q, true)).toBe(300_000n + APPROVE_GAS);
  });
  it("the pricer carries it to the row", () => {
    const base = {sourceAmount: "1", destAmount: "1", minDestAmount: "1", etaSeconds: 15, feeUsd: 0, validUntilMs: 0, tags: [], relativeValue: 1, netValueUsd: null};
    const gas = gasPricer({evm: true, isToken: true}, 1_000_000_000n, 2000, (x) => x.provider === "fynd");
    const shown = toWebRoute({...base, ...q}, {chain: "eip155:1", isToken: true}, gas);
    expect(shown.approvalInPlace).toBe(true);
    expect(shown.gasUsd).toBeCloseTo(0.3, 6);
    expect(routeMeta(shown)).toContain("approved");
    expect(routeMeta(shown)).not.toContain("approval");
    const other = toRouteView({...base, ...q, provider: "lifi"}, {chain: "eip155:1", isToken: true}, gas);
    expect(other.approvalInPlace).toBeUndefined();
    expect(other.gasUsd).toBeCloseTo(0.41, 6);
  });
});
