/**
 * CCTP between EVM and Solana (cctp 0.7, D73) through the page's real wiring: claim.ts previewClaim / claimSwap →
 * armSolanaClaim → the kit's RouterSwap2Protocol.claimSwap2 → the gated account, with the package's own checks
 * (cctpVerifyClaim, cctpClaimTargets) on a venue whose builds are faked; and the in-page gate's hold on the burn
 * (checkPlanBrowser with pins.ts's real CCTP rule → cctpSolanaProblem → cctpVerifyQuote). Every Solana transaction is
 * built with the package's own encoders (@anywalletkit/protocol-swap2-cctp/solana), so the checks decode real wire
 * bytes. No network, no wallet.
 */
import "fake-indexeddb/auto";
import {describe, expect, it} from "vitest";
import {encodeFunctionData, parseAbi, zeroHash, type WalletClient} from "viem";
import {base} from "viem/chains";
import {CrossChainRouter} from "@anywalletkit/protocol-swap2-router/router";
import type {CrossChainProvider, IntentRef, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import type {Swap2ExecutionPlan} from "@anywalletkit/protocol-swap2-core/swap2/base";
import {cctpClaimTargets, cctpVerifyClaim} from "@anywalletkit/protocol-swap2-cctp/provider";
import {CCTP_SOLANA, MESSAGE_TRANSMITTER_V2, TOKEN_MESSENGER_V2} from "@anywalletkit/protocol-swap2-cctp/config";
import * as S from "@anywalletkit/protocol-swap2-cctp/solana";
import {getTransactionDecoder, getTransactionEncoder} from "@solana/kit";
import {privateKeySigner} from "@anywalletkit/core";
import type {Wallet, WalletAccount} from "@wallet-standard/base";
import type {EvmSourceSigner, ReviewedSwap, SolanaSourceSigner} from "../../../src/contracts/execution";
import {armSolanaClaim, claimSwap, messageWithoutBlockhash, previewClaim} from "../../../src/execute/claim";
import {checkPlanBrowser, createSwapGate, SwapGateRefusal} from "../../../src/execute/gate";
import {encodeSwapId} from "../../../src/execute/ids";
import {venueRule} from "../../../src/execute/pins";
import {signingWindow, walletStandardSigner, type SolanaEngineAccount} from "../../../src/execute/accounts/solana";

/** The connected Solana wallet: the claimer of a claim into Solana, the sender of a burn from Solana. */
const ME = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
const RECIPIENT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const ATTACKER = "Fg6PaFpoGXkYsidMpWTK6W2BeZ7FEfcYkg476zPFsLnS";
const FEE_RECIPIENT = "4BPnUzFDibVcWQ5zzixGodRUHwqDxHYpUPdPYus3Bn56";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const EVM_RECIPIENT: `0x${string}` = "0x3333333333333333333333333333333333333333";
const EVM_ATTACKER: `0x${string}` = "0x4444444444444444444444444444444444444444";
const BLOCKHASH_PREVIEW = "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM";
const BLOCKHASH_REBUILD = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
const AMOUNT = 10_000_000n;

/** Base → Solana (Fast): the id the page keeps, the EVM burn's hash as source. */
const TO_SOLANA_ID = encodeSwapId("cctp", `cctp:6:5:1000:${RECIPIENT}:${AMOUNT}`, `0x${"ab".repeat(32)}`);
/** Solana → Base (Standard): the burn's signature as the source hash. */
const FROM_SOLANA_ID = encodeSwapId("cctp", `cctp:5:6:2000:${EVM_RECIPIENT}:${AMOUNT}`, "5".repeat(87));

/** A CCTP V2 burn message (header 148 bytes + burn body 228 bytes), as Circle attests it. */
function burnMessage(o: {src: number; dst: number; sender: Uint8Array; recipient: Uint8Array; threshold: number; burnToken: Uint8Array; mintRecipient: Uint8Array; maxFee?: bigint; feeExecuted?: bigint}): Uint8Array {
  const m = new Uint8Array(148 + 228);
  const v = new DataView(m.buffer);
  const u256 = (at: number, x: bigint) => v.setBigUint64(at + 24, x, false);
  v.setUint32(0, 1);
  v.setUint32(4, o.src);
  v.setUint32(8, o.dst);
  m.set(new Uint8Array(32).fill(0x11), 12);
  m.set(o.sender, 44);
  m.set(o.recipient, 76);
  v.setUint32(140, o.threshold);
  v.setUint32(144, o.threshold);
  v.setUint32(148, 1);
  m.set(o.burnToken, 152);
  m.set(o.mintRecipient, 184);
  u256(216, AMOUNT);
  m.set(new Uint8Array(32).fill(7), 248);
  u256(280, o.maxFee ?? 0n);
  u256(312, o.feeExecuted ?? 0n);
  return m;
}
const baseToSolana = (owner: string) =>
  burnMessage({
    src: 6,
    dst: 5,
    sender: S.evmBytes32(TOKEN_MESSENGER_V2),
    recipient: S.pubkeyBytes(CCTP_SOLANA.tokenMessengerMinter),
    threshold: 1000,
    burnToken: S.evmBytes32(BASE_USDC),
    mintRecipient: S.pubkeyBytes(S.associatedTokenAddress(owner)),
    maxFee: 1430n,
    feeExecuted: 1300n,
  });
const solanaToBase = (recipient: string) =>
  burnMessage({
    src: 5,
    dst: 6,
    sender: S.pubkeyBytes(CCTP_SOLANA.tokenMessengerMinter),
    recipient: S.evmBytes32(TOKEN_MESSENGER_V2),
    threshold: 2000,
    burnToken: S.pubkeyBytes(CCTP_SOLANA.usdc),
    mintRecipient: S.evmBytes32(recipient),
  });

/** The claim the venue builds into Solana: compute budget, the recipient's ATA (idempotent), receive_message. */
function solanaClaim(o: {claimer?: string; owner?: string; blockhash?: string; cuPrice?: bigint} = {}): string {
  const claimer = o.claimer ?? ME;
  const owner = o.owner ?? RECIPIENT;
  const ixs = [
    S.setComputeUnitLimit(300_000),
    S.setComputeUnitPrice(o.cuPrice ?? 100_000n),
    S.createAtaIdempotent(claimer, owner),
    S.receiveMessage({
      payer: claimer,
      message: baseToSolana(owner),
      attestation: new Uint8Array(130).fill(0x33),
      recipientTokenAccount: S.associatedTokenAddress(owner),
      feeRecipientTokenAccount: S.associatedTokenAddress(FEE_RECIPIENT),
    }),
  ];
  return S.wireOf(S.compile(claimer, {blockhash: o.blockhash ?? BLOCKHASH_PREVIEW, lastValidBlockHeight: 1000n}, ixs, {lookupTable: true}));
}
const solanaClaimTx = (serializedTx: string): UnsignedTx => ({chain: "solana:mainnet", to: CCTP_SOLANA.messageTransmitter, value: "0", serializedTx});
/** The claimer the venue builds for, refused without one as the real provider does ("claim with a Solana account"). */
const claimerOf = (ref: IntentRef): string => {
  if (!ref.claimer) throw new Error("cctp: this claim is on Solana — claim with a Solana account (the account given is not on Solana)");
  return ref.claimer;
};

const RECEIVE_ABI = parseAbi(["function receiveMessage(bytes message, bytes attestation) returns (bool)"]);
const baseClaimTx = (recipient: string, attestation: `0x${string}` = `0x${"33".repeat(65)}`): UnsignedTx => ({
  chain: "eip155:8453",
  to: MESSAGE_TRANSMITTER_V2,
  value: "0",
  chainId: 8453,
  data: encodeFunctionData({abi: RECEIVE_ABI, functionName: "receiveMessage", args: [`0x${S.hexOf(solanaToBase(recipient))}`, attestation]}),
});

/** A CCTP venue whose claims are `build`'s, held by the package's own claim check and claim targets. */
function cctpVenue(build: (ref: IntentRef, n: number) => UnsignedTx | null): CrossChainProvider & {refs: IntentRef[]} {
  const refs: IntentRef[] = [];
  return {
    name: "cctp",
    supportsSameChain: false,
    enabled: () => true,
    supportsRoute: () => true,
    getQuote: async () => null,
    buildDeposit: async () => ({chain: "", to: "", value: "0"}),
    trackIntent: async () => ({state: "pending"}),
    buildClaim: async (ref) => {
      refs.push(ref);
      return build(ref, refs.length - 1);
    },
    verifyClaim: cctpVerifyClaim,
    claimTargets: cctpClaimTargets,
    refs,
  };
}

/** The connected Solana wallet as claimSwap is handed it, and the engine account it is signed through (faked). */
function solanaClaimer(address = ME) {
  const sent: {tx: string; expect: unknown}[] = [];
  const account: SolanaEngineAccount = {
    chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    getAddress: async () => address,
    getBalance: async () => 10n ** 9n,
    getTokenInfo: async () => ({}) as never,
    sendTransaction: async () => {
      throw new Error("not a claim");
    },
    transfer: async () => {
      throw new Error("not a claim");
    },
    sendSerializedTransaction: async (tx, expect) => {
      sent.push({tx, expect});
      return {hash: "S".repeat(87), fee: 5000n};
    },
  };
  const signer = {family: "solana", wallet: {accounts: [{address}]}, account: {address}, rpcUrls: []} as unknown as SolanaSourceSigner;
  return {signer, sent, deps: {solanaAccount: () => account}};
}

describe("a claim into Solana (Base → Solana)", () => {
  it("previews for the paying wallet, checked against the swap; null while the attestation is pending", async () => {
    const venue = cctpVenue((ref) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref)})));
    const router = () => new CrossChainRouter([venue]);
    expect(await previewClaim(TO_SOLANA_ID, ME, {router})).toEqual({chain: "solana:mainnet", kind: "serialized", serializedTx: solanaClaim()});
    expect(venue.refs[0]).toMatchObject({claimer: ME, sourceTxHash: `0x${"ab".repeat(32)}`});
    expect(await previewClaim(TO_SOLANA_ID, ME, {router: () => new CrossChainRouter([cctpVenue(() => null)])})).toBeNull();
  });

  it("refuses at the preview: no claimer, a malformed claim, another fee payer, a mint to another account", async () => {
    const at = (build: (ref: IntentRef) => UnsignedTx | null, claimer: string | null = ME) =>
      previewClaim(TO_SOLANA_ID, claimer ?? undefined, {router: () => new CrossChainRouter([cctpVenue(build)])});
    await expect(at(() => solanaClaimTx(solanaClaim()), null)).rejects.toThrow(/Connect a Solana wallet/);
    await expect(at(() => ({...solanaClaimTx(solanaClaim()), data: "0xdeadbeef"}))).rejects.toThrow(/malformed/);
    await expect(at(() => ({...solanaClaimTx(solanaClaim()), value: "1"}))).rejects.toThrow(/malformed/);
    await expect(at(() => solanaClaimTx("AQID"))).rejects.toThrow(/malformed/);
    await expect(at(() => solanaClaimTx(solanaClaim({claimer: ATTACKER})))).rejects.toThrow(/paid by another account/);
    await expect(at((ref) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref), owner: ATTACKER})))).rejects.toThrow(/doesn't match this swap/);
    // A venue that can't check its claim on Solana never gets one shown.
    const unchecked = {...cctpVenue((ref) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref)}))), verifyClaim: undefined};
    await expect(previewClaim(TO_SOLANA_ID, ME, {router: () => new CrossChainRouter([unchecked])})).rejects.toThrow(/can't check a claim/);
  });

  it("signs exactly the engine's rebuild (only its blockhash new), once, within 0.003 SOL", async () => {
    const venue = cctpVenue((ref, n) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref), blockhash: n === 0 ? BLOCKHASH_PREVIEW : BLOCKHASH_REBUILD})));
    const {signer, sent, deps} = solanaClaimer();
    const res = await claimSwap(TO_SOLANA_ID, signer, {router: () => new CrossChainRouter([venue]), ...deps});
    expect(res).toMatchObject({chain: "solana:mainnet", hash: "S".repeat(87)});
    expect(sent).toEqual([{tx: solanaClaim({blockhash: BLOCKHASH_REBUILD}), expect: {maxValueOut: "3000000"}}]);
    // Built for this wallet both times: the preview and claimSwap2's own build.
    expect(venue.refs.map((r) => r.claimer)).toEqual([ME, ME]);
  });

  it.each([
    ["mints to another USDC account", {owner: ATTACKER}],
    ["is paid by another account", {claimer: ATTACKER}],
    ["raises the compute price", {cuPrice: 2_000_000n}],
  ] as const)("refuses a rebuild that %s — nothing signed", async (_label, tamper) => {
    const venue = cctpVenue((ref, n) =>
      solanaClaimTx(n === 0 ? solanaClaim({claimer: claimerOf(ref)}) : solanaClaim({claimer: claimerOf(ref), blockhash: BLOCKHASH_REBUILD, ...tamper})),
    );
    const {signer, sent, deps} = solanaClaimer();
    // 2 000 000 µlamports is still within the package's own bound: only the comparison with the preview refuses it.
    await expect(claimSwap(TO_SOLANA_ID, signer, {router: () => new CrossChainRouter([venue]), ...deps})).rejects.toThrow(/changed since it was shown/);
    expect(sent).toHaveLength(0);
  });

  it("arms only a rebuild whose message is the preview's but for the blockhash; nothing armed → the gate refuses", async () => {
    expect(messageWithoutBlockhash(solanaClaim())).toEqual(messageWithoutBlockhash(solanaClaim({blockhash: BLOCKHASH_REBUILD})));
    expect(messageWithoutBlockhash(solanaClaim())).not.toEqual(messageWithoutBlockhash(solanaClaim({cuPrice: 100_001n})));
    expect(messageWithoutBlockhash("AQID")).toBeNull();
    const gate = createSwapGate("solana:mainnet");
    const venue = cctpVenue((ref) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref), blockhash: BLOCKHASH_REBUILD})));
    const watched = armSolanaClaim(venue, gate, "solana:mainnet", ME, solanaClaim());
    // Before the build nothing is armed: a write is refused.
    expect(gate.consume({chain: "solana:mainnet", method: "sendSerialized", raw: solanaClaim({blockhash: BLOCKHASH_REBUILD})})).toBe(false);
    // Another swap's intent (another recipient): the claim built for this one fails the venue's check — nothing armed.
    await expect(watched.buildClaim!({intentId: `cctp:6:5:1000:${ATTACKER}:${AMOUNT}`, sourceTxHash: `0x${"ab".repeat(32)}`, claimer: ME})).rejects.toThrow(/doesn't match this swap/);
    expect(gate.remaining()).toBe(0);
    await watched.buildClaim!({intentId: `cctp:6:5:1000:${RECIPIENT}:${AMOUNT}`, sourceTxHash: `0x${"ab".repeat(32)}`, claimer: ME});
    expect(gate.consume({chain: "solana:mainnet", method: "sendSerialized", raw: solanaClaim()})).toBe(false); // the preview's own bytes: not what was armed
    expect(gate.remaining()).toBe(0); // …and a stray write disarms the rest
    await watched.buildClaim!({intentId: `cctp:6:5:1000:${RECIPIENT}:${AMOUNT}`, sourceTxHash: `0x${"ab".repeat(32)}`, claimer: ME});
    expect(gate.consume({chain: "solana:mainnet", method: "sendSerialized", raw: solanaClaim({blockhash: BLOCKHASH_REBUILD})})).toBe(true);
    expect(gate.consume({chain: "solana:mainnet", method: "sendSerialized", raw: solanaClaim({blockhash: BLOCKHASH_REBUILD})})).toBe(false); // once
    // Built for someone else than the account that pays: refused before arming.
    await expect(watched.buildClaim!({intentId: `cctp:6:5:1000:${RECIPIENT}:${AMOUNT}`, claimer: ATTACKER})).rejects.toThrow(/another account/);
  });

  it("needs a Solana wallet: an EVM signer is refused, and so is a wallet whose account switched", async () => {
    const venue = cctpVenue((ref) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref)})));
    const router = () => new CrossChainRouter([venue]);
    const evm = {family: "evm", chain: base, owner: EVM_RECIPIENT} as unknown as EvmSourceSigner;
    // The page's own words, before the venue is asked at all (its id names the Solana destination).
    await expect(claimSwap(TO_SOLANA_ID, evm, {router})).rejects.toThrow("Connect a Solana wallet to claim on Solana — nothing was sent.");
    await expect(previewClaim(TO_SOLANA_ID, undefined, {router})).rejects.toThrow("Connect a Solana wallet to pay the claim on Solana — nothing was signed.");
    expect(venue.refs).toHaveLength(0);
    const {sent, deps} = solanaClaimer();
    const switched = {family: "solana", wallet: {accounts: [{address: ATTACKER}]}, account: {address: ME}, rpcUrls: []} as unknown as SolanaSourceSigner;
    await expect(claimSwap(TO_SOLANA_ID, switched, {router, ...deps})).rejects.toThrow(/switched accounts/);
    expect(sent).toHaveLength(0);
  });
});

describe("a claim on EVM of a burn from Solana (Solana → Base)", () => {
  function evmSigner(owner: `0x${string}` = EVM_RECIPIENT) {
    const calls: unknown[] = [];
    const wallet = {
      getAddresses: async () => [owner],
      getChainId: async () => 8453,
      sendTransaction: async (args: unknown) => {
        calls.push(args);
        return `0x${"c".repeat(64)}`;
      },
    } as unknown as WalletClient;
    const pub = {getCode: async () => undefined, getBlockNumber: async () => 10n, waitForTransactionReceipt: async () => ({status: "success", blockNumber: 1n})} as unknown as EvmSourceSigner["pub"];
    const signer: EvmSourceSigner = {family: "evm", wallet, pub, chain: base, rpcUrls: [], owner, transport: "injected"};
    const reads = {
      getBalance: async () => 10n ** 18n,
      getAllowance: async () => 0n,
      getTokenInfo: async () => ({decimals: 6}) as never,
      quoteSendTransaction: async () => ({fee: 1n}),
      simulateTransaction: async () => ({ok: true as const, gas: 1n, returnData: "0x" as const}),
    };
    return {signer, calls, reads};
  }

  it("previews and sends receiveMessage on Base minting to the reviewed recipient", async () => {
    const router = () => new CrossChainRouter([cctpVenue(() => baseClaimTx(EVM_RECIPIENT))]);
    expect(await previewClaim(FROM_SOLANA_ID, undefined, {router})).toMatchObject({kind: "call", to: MESSAGE_TRANSMITTER_V2, value: 0n});
    const {signer, calls, reads} = evmSigner();
    await claimSwap(FROM_SOLANA_ID, signer, {router, evmReads: () => reads});
    expect(calls).toHaveLength(1);
  });

  it("refuses a claim whose attested message mints to another address, before any wallet is reached", async () => {
    const router = () => new CrossChainRouter([cctpVenue(() => baseClaimTx(EVM_ATTACKER))]);
    await expect(previewClaim(FROM_SOLANA_ID, undefined, {router})).rejects.toThrow(/doesn't match this swap/);
    const {signer, calls, reads} = evmSigner();
    await expect(claimSwap(FROM_SOLANA_ID, signer, {router, evmReads: () => reads})).rejects.toThrow(/doesn't match this swap/);
    expect(calls).toHaveLength(0);
  });

  it("refuses a Solana claim for an EVM route's id (the venue's check)", async () => {
    const evmId = encodeSwapId("cctp", "cctp:6:3:1000:0xabc", "0xsrc");
    const router = () => new CrossChainRouter([cctpVenue((ref) => solanaClaimTx(solanaClaim({claimer: claimerOf(ref)})))]);
    await expect(previewClaim(evmId, ME, {router})).rejects.toThrow(/doesn't match this swap/);
  });

  it("refuses an EVM rebuild the gate didn't arm (another attestation, still this swap's message) — the wallet is never asked", async () => {
    const venue = cctpVenue((_ref, n) => baseClaimTx(EVM_RECIPIENT, n === 0 ? undefined : `0x${"44".repeat(65)}`));
    const router = () => new CrossChainRouter([venue]);
    const {signer, calls, reads} = evmSigner();
    await expect(claimSwap(FROM_SOLANA_ID, signer, {router, evmReads: () => reads})).rejects.toBeInstanceOf(SwapGateRefusal);
    expect(calls).toHaveLength(0);
    expect(venue.refs).toHaveLength(2); // the preview, then claimSwap2's own rebuild — refused at the gate
  });

  it("may be paid by any EVM wallet on Base: a recipient pasted as an address still gets the USDC (no destination caller)", async () => {
    const router = () => new CrossChainRouter([cctpVenue(() => baseClaimTx(EVM_RECIPIENT))]);
    const {signer, calls, reads} = evmSigner(EVM_ATTACKER);
    await claimSwap(FROM_SOLANA_ID, signer, {router, evmReads: () => reads});
    expect(calls).toEqual([expect.objectContaining({to: MESSAGE_TRANSMITTER_V2, data: baseClaimTx(EVM_RECIPIENT).data})]);
  });
});

// ── the burn, held by the in-page gate (pins.ts's CCTP rule → gate.ts cctpSolanaProblem) ──

const cctp = venueRule("cctp");

/** A Solana → Base burn as the venue builds it: deposit_for_burn, co-signed by a fresh event account. */
function solanaBurn(o: {recipient?: string; amount?: bigint; sender?: string; domain?: number; maxFee?: bigint; threshold?: number; cuPrice?: bigint; extra?: boolean} = {}): string {
  const event = S.eventKeypair();
  const sender = o.sender ?? ME;
  const burn = S.depositForBurn({
    owner: sender,
    eventAccount: event.address,
    amount: o.amount ?? AMOUNT,
    destinationDomain: o.domain ?? 6,
    mintRecipient: S.evmBytes32(o.recipient ?? EVM_RECIPIENT),
    maxFee: o.maxFee ?? 0n,
    minFinalityThreshold: o.threshold ?? 2000,
  });
  const ixs = [S.setComputeUnitLimit(120_000), S.setComputeUnitPrice(o.cuPrice ?? 100_000n), burn, ...(o.extra ? [S.createAtaIdempotent(sender, ATTACKER)] : [])];
  return S.wireOf(S.signWith(S.compile(sender, {blockhash: BLOCKHASH_PREVIEW, lastValidBlockHeight: 1000n}, ixs), event));
}

const fromSolana: ReviewedSwap = {
  provider: "cctp",
  routeId: "standard",
  fromChain: "solana:mainnet",
  fromContract: CCTP_SOLANA.usdc,
  amountIn: AMOUNT,
  destChain: "eip155:8453",
  destToken: BASE_USDC,
  recipient: EVM_RECIPIENT,
  refundAddress: ME,
  minOut: AMOUNT - 1_000n,
  slippageBps: 0,
  approvalSpender: null,
  nativeFee: 0n,
};
const planFromSolana = (serializedTx: string, over: Partial<Swap2ExecutionPlan> = {}): Swap2ExecutionPlan => ({
  provider: "cctp",
  routeId: "standard",
  fromChain: "solana:mainnet",
  destChain: "eip155:8453",
  destToken: BASE_USDC,
  recipient: EVM_RECIPIENT,
  refundAddress: ME,
  sourceAmount: AMOUNT,
  destAmount: AMOUNT,
  minDestAmount: AMOUNT,
  feeUsd: 0,
  etaSeconds: 60,
  validUntilMs: Date.now() + 45_000,
  approvals: [],
  source: {kind: "serialized", serializedTx},
  ...over,
});

describe("a burn from Solana (Solana → Base) at the gate", () => {
  it("passes the venue's burn as built, against the review", () => {
    expect(checkPlanBrowser(planFromSolana(solanaBurn()), fromSolana, cctp)).toBeNull();
  });

  it.each([
    ["mints to another EVM address", {recipient: EVM_ATTACKER}, /mints to/],
    ["burns another amount", {amount: AMOUNT - 1n}, /moves/],
    ["is paid and signed by another wallet", {sender: ATTACKER}, /not the sender/],
    ["mints on another domain", {domain: 3}, /domain 3/],
    ["takes more fee than the reviewed minimum leaves", {maxFee: 5_000n}, /leaves less/],
    ["is a Fast burn where Standard was reviewed", {threshold: 1000}, /fast transfer, not the 'standard' route/],
    ["raises the compute price past the package's bound", {cuPrice: 5_000_000n}, /price/],
    ["carries another instruction", {extra: true}, /instructions besides/],
  ] as const)("refuses a burn that %s", (_label, tamper, why) => {
    const res = checkPlanBrowser(planFromSolana(solanaBurn(tamper)), fromSolana, cctp);
    expect(res).toMatch(/isn't the one you reviewed/);
    expect(res).toMatch(why);
  });

  it("refuses an event account signature that isn't valid, a burn already signed by the wallet, and a non-burn payment", () => {
    const wire = solanaBurn();
    const tx = getTransactionDecoder().decode(S.fromBase64(wire));
    const [payer, event] = Object.keys(tx.signatures);
    const forged = {...tx, signatures: {[payer!]: null, [event!]: new Uint8Array(64).fill(1)}};
    expect(checkPlanBrowser(planFromSolana(S.toBase64(new Uint8Array(getTransactionEncoder().encode(forged as never)))), fromSolana, cctp)).toMatch(/event account's signature/);
    const presigned = {...tx, signatures: {[payer!]: new Uint8Array(64).fill(2), [event!]: tx.signatures[event as keyof typeof tx.signatures]}};
    expect(checkPlanBrowser(planFromSolana(S.toBase64(new Uint8Array(getTransactionEncoder().encode(presigned as never)))), fromSolana, cctp)).toMatch(/already carries a sender signature/);
    // CCTP pays from Solana only by its burn: a plain SPL transfer or SOL send is refused, whatever its recipient.
    expect(checkPlanBrowser(planFromSolana("", {source: {kind: "token-transfer", token: CCTP_SOLANA.usdc, recipient: ATTACKER, amount: AMOUNT}}), fromSolana, cctp)).toMatch(/never makes/);
    expect(checkPlanBrowser(planFromSolana("", {source: {kind: "call", to: ATTACKER, value: 0n}}), fromSolana, cctp)).toMatch(/never makes/);
  });

  it("refuses the plan's own minimum when the burn's fee can't leave it, and a review without the Fast / Standard pick", () => {
    expect(checkPlanBrowser(planFromSolana(solanaBurn({maxFee: 500n})), fromSolana, cctp)).toMatch(/leaves less/); // the plan claims all of it
    expect(checkPlanBrowser(planFromSolana(solanaBurn({maxFee: 500n}), {minDestAmount: AMOUNT - 500n}), fromSolana, cctp)).toBeNull();
    const {routeId: _drop, ...noRoute} = fromSolana;
    expect(checkPlanBrowser(planFromSolana(solanaBurn(), {routeId: undefined}), noRoute, cctp)).toMatch(/Fast or Standard/);
  });
});

describe("a burn into Solana (Base → Solana) at the gate", () => {
  const TOKEN_MESSENGER_ABI = parseAbi([
    "function depositForBurn(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold)",
  ]);
  const toSolana: ReviewedSwap = {
    provider: "cctp",
    routeId: "fast",
    fromChain: "eip155:8453",
    fromContract: BASE_USDC,
    amountIn: AMOUNT,
    destChain: "solana:mainnet",
    destToken: CCTP_SOLANA.usdc,
    recipient: RECIPIENT,
    refundAddress: EVM_RECIPIENT,
    minOut: AMOUNT - 2_000n,
    slippageBps: 0,
    approvalSpender: TOKEN_MESSENGER_V2,
    nativeFee: 0n,
  };
  const burnData = (o: {mintRecipient?: `0x${string}`; amount?: bigint; caller?: `0x${string}`; maxFee?: bigint; threshold?: number; token?: `0x${string}`} = {}) =>
    encodeFunctionData({
      abi: TOKEN_MESSENGER_ABI,
      functionName: "depositForBurn",
      args: [o.amount ?? AMOUNT, 5, o.mintRecipient ?? `0x${S.hexOf(S.pubkeyBytes(S.associatedTokenAddress(RECIPIENT)))}`, o.token ?? BASE_USDC, o.caller ?? zeroHash, o.maxFee ?? 1_430n, o.threshold ?? 1000],
    });
  const plan = (data: string, over: Partial<Swap2ExecutionPlan> = {}): Swap2ExecutionPlan => ({
    ...planFromSolana(""),
    routeId: "fast",
    fromChain: "eip155:8453",
    destChain: "solana:mainnet",
    destToken: CCTP_SOLANA.usdc,
    recipient: RECIPIENT,
    refundAddress: EVM_RECIPIENT,
    minDestAmount: AMOUNT - 1_430n,
    approvals: [{token: BASE_USDC, spender: TOKEN_MESSENGER_V2, amount: AMOUNT, chainId: 8453}],
    source: {kind: "call", to: TOKEN_MESSENGER_V2, data, value: 0n, chainId: 8453},
    ...over,
  });

  it("passes depositForBurn to the recipient's USDC account on domain 5", () => {
    expect(checkPlanBrowser(plan(burnData()), toSolana, cctp)).toBeNull();
  });

  it.each([
    ["mints to another wallet's USDC account", {mintRecipient: `0x${S.hexOf(S.pubkeyBytes(S.associatedTokenAddress(ATTACKER)))}` as const}, /mints to/],
    ["mints to the wallet address itself, not its USDC account", {mintRecipient: `0x${S.hexOf(S.pubkeyBytes(RECIPIENT))}` as const}, /mints to/],
    ["names a destination caller", {caller: `0x${"11".repeat(32)}` as const}, /destination caller/],
    ["burns another amount", {amount: AMOUNT + 1n}, /moves/],
    ["is a Standard burn where Fast was reviewed", {threshold: 2000}, /standard transfer/],
    ["takes more fee than the review leaves", {maxFee: 3_000n}, /leaves less/],
    ["burns another token than Base's USDC", {token: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2"}, /spends/],
  ] as const)("refuses a burn that %s", (_label, tamper, why) => {
    const res = checkPlanBrowser(plan(burnData(tamper)), toSolana, cctp);
    expect(res).toMatch(/isn't the one you reviewed/);
    expect(res).toMatch(why);
  });

  it("keeps the pins: another contract is refused before the burn is read", () => {
    expect(checkPlanBrowser(plan(burnData(), {source: {kind: "call", to: EVM_ATTACKER, data: burnData(), value: 0n, chainId: 8453}}), toSolana, cctp)).toMatch(/doesn't trust/);
    expect(checkPlanBrowser(plan(burnData(), {source: {kind: "call", to: TOKEN_MESSENGER_V2, data: burnData(), value: 1n, chainId: 8453}}), toSolana, cctp)).toMatch(/sends more|no value/);
  });

  it("refuses a recipient no wallet signs for: an off-curve address (a PDA — here a USDC token account itself)", () => {
    const pda = S.associatedTokenAddress(RECIPIENT);
    const mint = `0x${S.hexOf(S.pubkeyBytes(S.associatedTokenAddress(pda)))}` as const;
    expect(checkPlanBrowser(plan(burnData({mintRecipient: mint}), {recipient: pda}), {...toSolana, recipient: pda}, cctp)).toMatch(/off the ed25519 curve/);
    // The honest recipient (a wallet) is on the curve.
    expect(checkPlanBrowser(plan(burnData()), toSolana, cctp)).toBeNull();
  });

  it("leaves EVM ↔ EVM CCTP to its pins, as before (its calldata isn't decoded here)", () => {
    const ARB_USDC = "0xaf88d065e77c8cC2239327C5EDb3A432268e5831";
    const evm: ReviewedSwap = {...toSolana, destChain: "eip155:42161", destToken: ARB_USDC, recipient: EVM_RECIPIENT};
    const p = plan("0xdeadbeef", {destChain: "eip155:42161", destToken: ARB_USDC, recipient: EVM_RECIPIENT});
    expect(checkPlanBrowser(p, evm, cctp)).toBeNull();
    expect(checkPlanBrowser({...p, source: {kind: "call", to: EVM_ATTACKER, data: "0xdeadbeef", value: 0n, chainId: 8453}}, evm, cctp)).toMatch(/doesn't trust/);
  });
});

describe("the Wallet Standard signer on a burn the event account signed first", () => {
  it("hands the wallet the unsigned message with both slots and returns only the wallet's own signature", async () => {
    const key = privateKeySigner("ed25519", crypto.getRandomValues(new Uint8Array(32)));
    const publicKey = await key.getPublicKey();
    const me = S.pubkeyString(publicKey);
    const wire = solanaBurn({sender: me});
    const decoded = getTransactionDecoder().decode(S.fromBase64(wire));
    const asked: Uint8Array[] = [];
    const account: WalletAccount = {address: me, publicKey, chains: ["solana:mainnet"], features: ["solana:signTransaction"]};
    const wallet = {
      version: "1.0.0",
      name: "Throwaway",
      icon: "data:image/svg+xml;base64,AA==",
      chains: ["solana:mainnet"],
      accounts: [account],
      features: {
        "solana:signTransaction": {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signTransaction: async ({transaction}: {transaction: Uint8Array}) => {
            asked.push(transaction);
            const tx = getTransactionDecoder().decode(transaction);
            const sig = await key.sign(new Uint8Array(tx.messageBytes), {scheme: "ed25519"});
            return [{signedTransaction: new Uint8Array(getTransactionEncoder().encode({...tx, signatures: {...tx.signatures, [me]: sig}} as never))}];
          },
        },
      },
    } as unknown as Wallet;
    const window = signingWindow();
    const signer = walletStandardSigner(wallet, account, window);
    window.open();
    const sig = await signer.sign(new Uint8Array(decoded.messageBytes), {scheme: "ed25519", context: "solana-message"});
    expect(S.validSignature(new Uint8Array(decoded.messageBytes), me, sig)).toBe(true);
    const handed = getTransactionDecoder().decode(asked[0]!);
    expect(Object.keys(handed.signatures)).toHaveLength(2);
    expect(Object.values(handed.signatures).every((x) => x === null || x.every((b) => b === 0))).toBe(true);
  });
});
