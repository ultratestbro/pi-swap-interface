/**
 * The destination-chain claim of a two-phase swap (CCTP mint) — engine.md §8.3, mobile execute.ts
 * previewClaim / claimSwap. The claim is built read-only first, checked and shown; on confirm it is ARMED exactly on a
 * fresh gate and the engine rebuilds and sends it through the gated account on the destination chain.
 *
 *   - EVM: the previewed call (target + calldata, no value) is armed; the wallet must already be switched there
 *     (claimSwap2 checks the live chain). A rebuild with other calldata matches nothing armed and is refused.
 *   - Solana (CCTP into Solana, cctp 0.7, D73): the claim is a serialized transaction with a recent blockhash, built for
 *     the account that signs and pays it (`IntentRef.claimer`), so claimSwap2's own build can't equal the preview byte
 *     for byte. The provider claimSwap2 sees is wrapped (armSolanaClaim): its build must be a Solana transaction for
 *     this claimer whose message is the preview's but for the 32-byte blockhash — same instructions, accounts, compute
 *     price and lookup — and pass the venue's own check against the swap again (cctpVerifyClaim); only then are those
 *     exact bytes armed. The engine checks it once more (only the venue's programs, no token or System instruction,
 *     the claimer alone signs and pays, unsigned yet), and the account's simulation holds the SOL it may lose to the
 *     claim's rent (claimNativeAllowance, 0.003 SOL) and refuses any token leaving it.
 *
 * Every claim is held to the swap it completes by the venue's check when it has one (CCTP: its verifyClaim), before it
 * is shown and before the wallet is reached; on Solana that check is required.
 */
import {CrossChainRouter} from "@anywalletkit/protocol-swap2-router/router";
import {RouterSwap2Protocol} from "@anywalletkit/protocol-swap2-router/swap2/router";
import {Swap2StatusError} from "@anywalletkit/protocol-swap2-core/errors";
import {decodeSolanaWire} from "@anywalletkit/protocol-swap2-core";
import {isSolanaEndpoint} from "@anywalletkit/protocol-swap2-cctp/config";
import {parseSolanaIntent} from "@anywalletkit/protocol-swap2-cctp/solana";
import type {CrossChainProvider, IntentRef, UnsignedTx} from "@anywalletkit/protocol-swap2-core/types";
import type {ClaimPreview, ClaimResult, EvmSourceSigner, SolanaSourceSigner, SourceSigner} from "../contracts/execution";
import {base64ToBytes, chainByCaip2Web} from "../catalog";
import {appRouter, delegate} from "../swap";
import {assertEoa, assertEvmWallet, evmEngineAccount, type EvmReads} from "./accounts/evm";
import {gateAccount} from "./accounts/gated";
import {signingWindow, solanaEngineAccount, type SigningWindow, type SolanaEngineAccount} from "./accounts/solana";
import {refusal} from "./errors";
import {createSwapGate, type SwapGate} from "./gate";
import {decodeSwapId} from "./ids";

/** What claims reach that tests replace. */
export interface ClaimDeps {
  /** The router the provider is looked up in; default appRouter(). */
  router?: () => CrossChainRouter;
  evmReads?: (signer: EvmSourceSigner) => EvmReads;
  /** The Solana engine account a claim into Solana is signed through; default the SDK account over the wallet. */
  solanaAccount?: (signer: SolanaSourceSigner, window: SigningWindow) => SolanaEngineAccount;
}

const MALFORMED = "The claim the venue built is malformed — nothing was signed.";

/** The one payload a claim may carry on its chain: plain calldata on EVM, a serialized transaction on Solana. */
export function claimShape(tx: UnsignedTx): ClaimPreview | null {
  if (typeof tx.chain !== "string") return null;
  if (tx.bodyBoc !== undefined || tx.typedData !== undefined || tx.memo !== undefined || tx.approvalAddress !== undefined || tx.permit !== undefined) return null;
  if (tx.chain.startsWith("eip155:")) {
    if (!tx.to || !tx.data || tx.serializedTx !== undefined) return null;
    let value: bigint;
    try {
      value = BigInt(tx.value || "0");
    } catch {
      return null;
    }
    return {chain: tx.chain, kind: "call", to: tx.to, data: tx.data, value};
  }
  if (tx.chain.startsWith("solana:")) {
    if (!tx.serializedTx || tx.data !== undefined || tx.chainId !== undefined || (tx.value !== undefined && tx.value !== "0")) return null;
    return {chain: tx.chain, kind: "serialized", serializedTx: tx.serializedTx};
  }
  return null;
}

/**
 * A claim held to the swap it completes by the venue's own check (CCTP: cctpVerifyClaim) — required for a claim on
 * Solana (and its claimer named), run on an EVM claim whenever the venue has one. Throws a refusal.
 */
async function checkClaim(provider: CrossChainProvider, ref: IntentRef, tx: UnsignedTx, solana: boolean): Promise<void> {
  const verify = provider.verifyClaim;
  if (!verify) {
    if (solana) throw refusal("This venue can't check a claim on Solana — nothing was signed.");
    return;
  }
  if (solana && !ref.claimer) throw refusal("The claim names no Solana account to pay it — nothing was signed.");
  let why: string | null;
  try {
    why = await verify.call(provider, ref, Object.freeze({...tx}));
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  }
  if (why !== null) throw refusal(`The claim doesn't match this swap (${String(why).slice(0, 200)}) — nothing was signed.`);
}

/** Solana's compact-u16 at `at`: [value, next offset]. */
function shortVec(b: Uint8Array, at: number): [number, number] {
  let v = 0;
  for (let k = 0; k < 3; k++) {
    const x = b[at + k];
    if (x === undefined) throw new Error("short");
    v |= (x & 0x7f) << (7 * k);
    if (!(x & 0x80)) return [v, at + k + 1];
  }
  throw new Error("bad length");
}

/**
 * A Solana wire transaction's message with its recent blockhash zeroed: two builds of the same claim compare equal
 * only when every instruction, account, compute price and lookup is the same. Null when it doesn't decode.
 */
export function messageWithoutBlockhash(serialized: string): Uint8Array | null {
  try {
    decodeSolanaWire(serialized); // the engine's own reader: refuses anything malformed or trailing
    const b = base64ToBytes(serialized);
    const [sigs, msgAt] = shortVec(b, 0);
    let at = msgAt + 64 * sigs;
    const start = at;
    if ((b[at] ?? 0) & 0x80) at += 1; // version 0 prefix
    at += 3; // header
    const [keys, keysAt] = shortVec(b, at);
    const hashAt = keysAt + 32 * keys;
    if (hashAt + 32 > b.length) return null;
    const msg = b.slice(start);
    msg.fill(0, hashAt - start, hashAt - start + 32);
    return msg;
  } catch {
    return null;
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The provider claimSwap2 sees for a claim into Solana: its `buildClaim` answer is held to the claim shown — a
 * serialized transaction on `claimChain`, built for `claimer`, whose message is the previewed one but for its recent
 * blockhash, passing the venue's check against the swap — and only then armed on `gate`, byte for byte, so the
 * account signs that transaction and nothing else. Anything else throws before anything is signed.
 */
export function armSolanaClaim(provider: CrossChainProvider, gate: SwapGate, claimChain: string, claimer: string, previewTx: string): CrossChainProvider {
  const shown = messageWithoutBlockhash(previewTx);
  const build = provider.buildClaim;
  if (!build) throw refusal("This venue has no claim step — nothing was signed.");
  return delegate(provider, {
    buildClaim: async (ref) => {
      const unsigned = await build.call(provider, ref);
      if (!unsigned) return unsigned;
      const shape = claimShape(unsigned);
      if (!shape || shape.kind !== "serialized" || unsigned.chain !== claimChain) throw refusal(MALFORMED);
      if (ref.claimer !== claimer) throw refusal("The claim was built for another account — nothing was signed.");
      // Only the blockhash may change since the claim was shown: the same instructions, accounts and compute price.
      const built = messageWithoutBlockhash(shape.serializedTx);
      if (!shown || !built || !sameBytes(shown, built)) throw refusal("The claim changed since it was shown — nothing was signed. Try again.");
      await checkClaim(provider, ref, unsigned, true);
      gate.arm([{kind: "serialized", tx: shape.serializedTx}]);
      return unsigned;
    },
  });
}

/**
 * Whether the claim of this swap is on Solana, read from its id alone (CCTP's Solana routes name both domains in the
 * intent id, cctp 0.7): so a claim that needs a Solana wallet is refused in this page's words before the venue is asked.
 */
function claimsOnSolana(ref: {provider: string; intentId: string}): boolean {
  if (ref.provider !== "cctp") return false;
  const intent = parseSolanaIntent(ref.intentId);
  return !!intent && isSolanaEndpoint(intent.dst);
}

const NEEDS_SOLANA = "Connect a Solana wallet to pay the claim on Solana — nothing was signed.";

/**
 * The claim a two-phase swap needs now (read-only; null while the attestation is pending), checked against the swap
 * and shown before the user confirms. `claimer`: the Solana address that will sign and pay a claim on Solana (the
 * venue builds it for that fee payer; the USDC goes to the swap's recipient whoever pays).
 */
export async function previewClaim(id: string, claimer?: string, deps: ClaimDeps = {}): Promise<ClaimPreview | null> {
  const ref = decodeSwapId(id);
  if (!ref) throw refusal("This isn't a swap id.");
  if (!claimer && claimsOnSolana(ref)) throw refusal(NEEDS_SOLANA);
  const provider = (deps.router ?? appRouter)().getProvider(ref.provider);
  if (!provider?.buildClaim) return null;
  const intent: IntentRef = {intentId: ref.intentId, ...(ref.sourceTxHash ? {sourceTxHash: ref.sourceTxHash} : {}), ...(claimer ? {claimer} : {})};
  const tx = await provider.buildClaim(intent);
  if (!tx) return null;
  const claim = claimShape(tx);
  if (!claim) throw refusal(MALFORMED);
  if (claim.kind === "serialized") {
    if (!claimer) throw refusal(NEEDS_SOLANA);
    let wire: ReturnType<typeof decodeSolanaWire>;
    try {
      wire = decodeSolanaWire(claim.serializedTx);
    } catch {
      throw refusal(MALFORMED);
    }
    if (wire.requiredSignatures !== 1 || wire.staticKeys[0] !== claimer) throw refusal("The claim is paid by another account than yours — nothing was signed.");
  }
  await checkClaim(provider, intent, tx, claim.kind === "serialized");
  return claim;
}

/**
 * Send the claim. EVM: from an EVM signer already on the destination chain. Solana: from the connected Solana wallet,
 * which pays it (the claimer). Call ONLY from the claim's confirm. Returns the claim hash and the id to keep polling with.
 */
export async function claimSwap(id: string, signer: SourceSigner, deps: ClaimDeps = {}): Promise<ClaimResult> {
  const ref = decodeSwapId(id);
  if (!ref) throw refusal("This isn't a swap id.");
  const claimer = signer.family === "solana" ? signer.account.address : undefined;
  if (!claimer && claimsOnSolana(ref)) throw refusal("Connect a Solana wallet to claim on Solana — nothing was sent.");
  const claim = await previewClaim(id, claimer, deps);
  if (!claim) throw new Swap2StatusError("swap2: the claim isn't ready yet — the attestation is still pending. Try again in a minute.");
  const chainName = chainByCaip2Web(claim.chain)?.name ?? claim.chain;
  const router = (deps.router ?? appRouter)();

  if (claim.kind === "serialized") {
    if (signer.family !== "solana" || !claimer) throw refusal(`Connect a Solana wallet to claim on ${chainName} — nothing was sent.`);
    if (!signer.wallet.accounts.some((a) => a.address === claimer))
      throw refusal("Your wallet switched accounts — nothing was sent. Switch back to the account you reviewed.");
    const provider = router.getProvider(ref.provider);
    if (!provider) throw refusal("This venue isn't available in this browser right now — nothing was sent.");
    const window = signingWindow();
    const raw = (deps.solanaAccount ?? solanaEngineAccount)(signer, window);
    if ((await raw.getAddress()) !== claimer) throw refusal("The wallet's account doesn't match the claim — nothing was sent.");
    const gate = createSwapGate(claim.chain);
    const account = gateAccount(raw, gate, window);
    // Nothing is armed until the engine's own build passed armSolanaClaim: a claim nothing armed is refused by the gate.
    const watched = armSolanaClaim(provider, gate, claim.chain, claimer, claim.serializedTx);
    const protocol = new RouterSwap2Protocol(undefined, {fromChain: claim.chain, router: new CrossChainRouter([watched])});
    try {
      const res = await protocol.claimSwap2(id, account);
      return {hash: res.hash, chain: res.chain, id: res.id};
    } finally {
      gate.disarm(); // never protocol.close(): the provider is the page's shared one (D2)
    }
  }

  if (!claim.chain.startsWith("eip155:")) throw refusal("Claims are only supported on EVM networks and Solana.");
  if (signer.family !== "evm") throw refusal(`Connect an EVM wallet on ${chainName} to claim — nothing was sent.`);
  if (`eip155:${signer.chain.id}` !== claim.chain) throw refusal(`Switch your wallet to ${chainName} to claim — nothing was sent.`);
  if (claim.value !== 0n) throw refusal("The claim asks for a payment it never needs — nothing was signed.");
  await assertEvmWallet(signer);
  await assertEoa(signer.pub, signer.owner, chainName);

  const gate = createSwapGate(claim.chain);
  gate.arm([{kind: "call", to: claim.to, data: claim.data, value: 0n}]);
  const account = gateAccount(evmEngineAccount(signer, deps.evmReads ? {reads: deps.evmReads(signer)} : {}), gate);
  const protocol = new RouterSwap2Protocol(undefined, {fromChain: claim.chain, router: router.only(ref.provider)});
  try {
    const res = await protocol.claimSwap2(id, account);
    return {hash: res.hash, chain: res.chain, id: res.id};
  } finally {
    gate.disarm(); // never protocol.close(): the providers are shared (D2)
  }
}
