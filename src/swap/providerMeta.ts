/**
 * What the UI knows about venues beyond the providers themselves (D17): display
 * names, which ones need a claim on arrival, and the approval spender a dry
 * quote leaves unnamed. Routing itself is the real providers' supportsRoute —
 * the mobile capability tables are not ported.
 */
import {ACROSS_NATIVE, acrossRouteOf} from "@anywalletkit/protocol-swap2-across/config";
import {acrossRouteUnpriced} from "@anywalletkit/protocol-swap2-across/pricing";
import {CF_VAULTS} from "@anywalletkit/protocol-swap2-chainflip/config";
import {ZEROEX_CHAINS, ZEROEX_PERMIT2, zeroExChain, zeroExChainId} from "@anywalletkit/protocol-swap2-0x/chains";
import {stargateRegistry} from "@anywalletkit/protocol-swap2-stargate/deployments";
import {COW_DEPLOYMENTS, COW_VAULT_RELAYER, deploymentOf} from "@anywalletkit/protocol-swap2-cow";
import {KYBER_ROUTER_V2, kyberChain} from "@anywalletkit/protocol-swap2-kyberswap/router";
import {LAYERSWAP_DEPOSITORY, LAYERSWAP_DEPOSITORY_CHAINS} from "@anywalletkit/protocol-swap2-layerswap/config";
import {oneInchChain, oneInchNativeSwaps, oneInchRouter} from "@anywalletkit/protocol-swap2-1inch/router";
import {FUSION_SETTLEMENTS} from "@anywalletkit/protocol-swap2-1inch/fusion-provider";
import {UNISWAPX_REACTORS} from "@anywalletkit/protocol-swap2-uniswapx/provider";
import {uniswapXNativeOutputRefused} from "@anywalletkit/protocol-swap2-uniswapx/orders";
import {nordsternChain} from "@anywalletkit/protocol-swap2-nordstern/pins";
import {nordsternNativeSwaps} from "@anywalletkit/protocol-swap2-nordstern/router";
import {chainByCaip2Web} from "../catalog";

/** Mobile lib/swap/providers.ts PROVIDER_NAMES, plus Curve, 0x, Across, CoW, KyberSwap, Layerswap, 1inch and Nordstern. */
export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
  near_intents: "NEAR Intents",
  lifi: "LI.FI",
  thorchain: "THORChain",
  cctp: "Circle CCTP",
  usdt0: "USDT0",
  stargate: "Stargate",
  chainflip: "Chainflip",
  relay: "Relay",
  symbiosis: "Symbiosis",
  omniston: "Omniston",
  uniswap: "Uniswap",
  curve: "Curve",
  wrap: "Wrap",
  balancer: "Balancer",
  fynd: "Fynd",
  jupiter: "Jupiter",
  zeroex: "0x",
  across: "Across",
  cow: "CoW Protocol",
  kyberswap: "KyberSwap",
  layerswap: "Layerswap",
  oneinch: "1inch",
  oneinch_fusion: "1inch Fusion",
  uniswapx: "UniswapX",
  nordstern: "Nordstern",
};

/** A venue's display name; unknown names pass through. */
export const providerName = (p: string): string => PROVIDER_NAMES[p] ?? p;

/**
 * The routes of a venue that offers several, by name (D47): CCTP's Fast Transfer (Circle's fee, minutes) and Standard
 * (no fee, waits for the source's finality). Stargate's one route ("taxi") isn't named: a venue's only route reads as
 * the venue.
 */
const ROUTE_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {cctp: {fast: "Fast", standard: "Standard"}};

/** Routes whose name is the venue's own version, read as one name (D53): "Uniswap v3", "Uniswap v4". */
const ROUTE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {uniswap: {v3: "Uniswap v3", v4: "Uniswap v4"}};

/** A route's display name: "Circle CCTP · Standard", "Uniswap v4"; a route not named above reads as its venue ("Stargate"). */
export function routeName(provider: string, routeId?: string): string {
  const labels = Object.hasOwn(ROUTE_LABELS, provider) ? ROUTE_LABELS[provider]! : undefined;
  if (routeId !== undefined && labels && Object.hasOwn(labels, routeId)) return labels[routeId]!;
  const names = Object.hasOwn(ROUTE_NAMES, provider) ? ROUTE_NAMES[provider]! : undefined;
  const route = routeId !== undefined && names && Object.hasOwn(names, routeId) ? names[routeId] : undefined;
  return route ? `${providerName(provider)} · ${route}` : providerName(provider);
}

/**
 * Delivery needs a claim transaction on the destination (the review says "claim
 * on arrival"). Not `!!provider.buildClaim`: usdt0 has one only to retry a
 * reverted delivery.
 */
export const TWO_PHASE: ReadonlySet<string> = new Set(["cctp"]);

/**
 * Inline copy of the SDK's AUDITED_OMNISTON_EVM_ORDER_PROTOCOLS (first entry per
 * chain, snapshot 2026-11-11), so the main bundle never imports the Omniston
 * package. providerMeta.test.ts asserts it equals the package export.
 */
export const OMNISTON_ORDER_PROTOCOL: Readonly<Record<string, string>> = {
  "eip155:1": "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9",
  "eip155:56": "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9",
  "eip155:137": "0xafCF681272AF10959736f45616eeCBC22D7095E2",
  "eip155:8453": "0xe7405fAcDEDB2512e91F2886BDff13231343aF5E",
  "eip155:42161": "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9",
  "eip155:43114": "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9",
  "eip155:196": "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9",
  "eip155:9745": "0xb5810aCfD45D85Eaa938bF90a5857295513DA7E9",
  "eip155:999": "0xD84778bbeEC5D2a8d17c6424249C438EC0b1ABE3",
};

/** 0x serves this EVM network (the page's table: Ethereum, Base, Arbitrum, Optimism, Polygon, Avalanche, BNB Chain, Monad). */
export const zeroExServes = (chain: string): boolean => !!zeroExChain(ZEROEX_CHAINS, zeroExChainId(chain));

/** KyberSwap serves this EVM network (its package's KYBER_CHAINS: 18 networks, D52). */
export const kyberServes = (chain: string): boolean => chain.startsWith("eip155:") && !!kyberChain(Number(chain.slice("eip155:".length)));

/**
 * 1inch serves this EVM network (its package's ONEINCH_CHAINS: Ethereum, BNB Chain, Polygon, Robinhood Chain, Base (D69),
 * Arbitrum, Optimism, Gnosis, Linea, Avalanche, Sonic, Unichain, Monad, HyperEVM, Arc (D71)).
 */
export const oneInchServes = (chain: string): boolean => chain.startsWith("eip155:") && !!oneInchChain(Number(chain.slice("eip155:".length)));

/** 1inch Fusion settles on this EVM network (its package's FUSION_SETTLEMENTS: the same fifteen chains; D70, D71). */
export const fusionServes = (chain: string): boolean => oneInchServes(chain) && !!FUSION_SETTLEMENTS[Number(chain.slice("eip155:".length))]?.length;

/** UniswapX pins a reactor on this EVM network (Ethereum, Base, Arbitrum, BNB Chain, Robinhood Chain; Avalanche, Arc; D70, D71). */
export const uniswapXServes = (chain: string): boolean => chain.startsWith("eip155:") && !!UNISWAPX_REACTORS[Number(chain.slice("eip155:".length))];

/**
 * Layerswap's Depository serves this EVM network (its package's LAYERSWAP_DEPOSITORY_CHAINS: 45 networks, D64) — the
 * only way an EVM source pays Layerswap here.
 */
export const layerswapDepositoryServes = (chain: string): boolean =>
  chain.startsWith("eip155:") && LAYERSWAP_DEPOSITORY_CHAINS.includes(Number(chain.slice("eip155:".length)));

/** Nordstern serves this EVM network (its package's NORDSTERN_CHAINS: 26 networks, each with its pinned router; D72). */
export const nordsternServes = (chain: string): boolean => chain.startsWith("eip155:") && !!nordsternChain(Number(chain.slice("eip155:".length)));

/** The chain's pinned Nordstern router, from its package (never the API's word), or null where it doesn't serve. */
export const nordsternRouter = (chain: string): string | null =>
  chain.startsWith("eip155:") ? (nordsternChain(Number(chain.slice("eip155:".length)))?.router ?? null) : null;

/** CoW serves this EVM network (its package's deployments: Ethereum, Arbitrum, Base). */
export const cowServes = (chain: string): boolean => chain.startsWith("eip155:") && !!deploymentOf(COW_DEPLOYMENTS, Number(chain.slice("eip155:".length)));

/**
 * The spender an ERC-20 source on `chain` must be approved for when the dry
 * quote names none, or null. Omniston: its gasless order is built after the
 * quote. Chainflip: a dry quote carries no txRequest, so the vault it will call
 * (CF_VAULTS) is named here. 0x: a price (dry) answer carries no transaction;
 * its token sales approve canonical Permit2 only, never a 0x contract (the
 * Settler pulls the input through a one-time Permit2 signature, D38).
 * KyberSwap: its dry quote is the route alone (no txRequest; the router only in
 * providerData), and every token sale approves exactly the input to the pinned
 * MetaAggregationRouterV2 (D52) — named here from the package, never from the
 * API's answer. Layerswap: its dry quote is a price alone (the swap and its
 * Depository call exist only once a live quote created them), and a token
 * sale approves exactly the input to the pinned Depository (D64). 1inch: a dry
 * quote carries no transaction (execution always quotes afresh), and a token sale approves exactly the input to the
 * chain's pinned Aggregation Router V6 (D69). Nordstern: a dry quote carries no transaction, and a token sale approves
 * exactly the input to the chain's pinned router (D72). Every other
 * EVM venue names txRequest.approvalAddress in its dry quote.
 */
export function orderSpender(provider: string, chain: string): string | null {
  if (provider === "omniston") return OMNISTON_ORDER_PROTOCOL[chain] ?? null;
  if (provider === "chainflip" && chain.startsWith("eip155:")) return CF_VAULTS[chain] ?? null;
  if (provider === "zeroex" && zeroExServes(chain)) return ZEROEX_PERMIT2;
  // CoW (D48): a token sale's allowance goes to the GPv2 vault relayer (or an EIP-2612 permit for it, decided at Confirm).
  if (provider === "cow" && cowServes(chain)) return COW_VAULT_RELAYER;
  if (provider === "kyberswap" && kyberServes(chain)) return KYBER_ROUTER_V2;
  if (provider === "layerswap" && layerswapDepositoryServes(chain)) return LAYERSWAP_DEPOSITORY;
  if (provider === "oneinch" && oneInchServes(chain)) return oneInchRouter(Number(chain.slice("eip155:".length))) ?? null;
  if (provider === "nordstern") return nordsternRouter(chain);
  // Fusion (D70): the router is the Limit Order Protocol, which pulls the input when a resolver fills the order.
  if (provider === "oneinch_fusion" && fusionServes(chain)) return oneInchRouter(Number(chain.slice("eip155:".length))) ?? null;
  // UniswapX (D70): Permit2, shared with the wallet's other open orders; the order's reactor pulls through it.
  if (provider === "uniswapx" && uniswapXServes(chain)) return ZEROEX_PERMIT2;
  return null;
}

/**
 * Venues whose token sale is paid by a one-time Permit2 signature transfer (swap2-core 0.13.0): the wallet signs a
 * PermitTransferFrom for exactly the input first, then (unless a standing Permit2 allowance covers it) approves
 * Permit2, then sends the swap carrying the signature. The review says so (D38).
 */
export const PERMIT2_VENUES: ReadonlySet<string> = new Set(["zeroex"]);

/**
 * Venues whose token sale is a signed order that solvers fill (CoW, D48): the wallet approves the venue's vault relayer
 * — or signs a gas-free EIP-2612 permit for it, when the token has one — then signs the order; no swap transaction.
 */
export const ORDER_VENUES: ReadonlySet<string> = new Set(["cow", "oneinch_fusion", "uniswapx"]);

/** One side of a pair as venueScope reads it (a SwapToken fits). */
export interface ScopeSide {
  caip2: string;
  family: string;
  symbol: string;
  /** null = the network's native coin; absent = unknown. */
  contract?: string | null;
  /** Imported by its address (D39): not in any venue's own token list. */
  imported?: boolean;
}

/**
 * Venues that serve listed tokens only (D39): their providers resolve both sides in their own asset lists, so a token
 * imported by its address is never asked of them (each one's supportsRoute is false). Probed 2026-11-15 with dry quotes
 * for DEGEN on Base, PEPE on Ethereum and BONK on Solana: Uniswap, LI.FI, Fynd and 0x quoted them on one network, LI.FI
 * between networks (EVM and Solana, either side), Relay into one (out of one it refuses: its deposit would first swap
 * through a router it doesn't sign for), Jupiter within Solana; Curve and Balancer are asked and find no pinned pool.
 */
export const LISTED_ONLY_VENUES: ReadonlySet<string> = new Set(["usdt0", "stargate", "cctp", "thorchain", "chainflip", "near_intents", "symbiosis", "omniston", "across", "layerswap"]);

/** Venues that also swap within one network (their own supportsSameChain); the router asks no other venue then. */
const SAME_CHAIN_VENUES: ReadonlySet<string> = new Set(["lifi", "uniswap", "curve", "wrap", "balancer", "fynd", "jupiter", "omniston", "zeroex", "cow", "kyberswap", "oneinch", "oneinch_fusion", "uniswapx", "nordstern"]);

const isSymbol = (x: ScopeSide, ...names: string[]) => names.includes(x.symbol.toUpperCase());

/**
 * Where the protocol itself goes beyond what its module serves here: USDT0 out of Tron or TON (not built in usdt0
 * 0.5.0). CCTP serves all of its networks since cctp 0.7 (Solana, D73).
 */
const BEYOND_MODULE: Readonly<Record<"cctp" | "usdt0", ReadonlySet<string>>> = {cctp: new Set(), usdt0: new Set(["tron", "ton"])};

/** Families a one-coin bridge serves here besides EVM: CCTP's Solana (domain 5, D73). */
const SERVED_BEYOND_EVM: Readonly<Record<"cctp" | "usdt0", ReadonlySet<string>>> = {cctp: new Set(["solana"]), usdt0: new Set()};

/**
 * Non-EVM destinations a module reaches from some EVM networks only: USDT0's Legacy Mesh into TON and Tron
 * (providers.ts meshDestinations). Its third source, Celo, sends a USDT the catalog doesn't list, so the pickers reach
 * it from these two.
 */
const INTO_FROM: Readonly<Partial<Record<"cctp" | "usdt0", Readonly<Record<string, string>>>>> = {
  usdt0: {ton: "Ethereum or Arbitrum", tron: "Ethereum or Arbitrum"},
};

/**
 * A one-coin bridge (CCTP: USDC, USDT0: USDT), by the first reason that holds: a network it doesn't serve ("yet" where
 * the protocol reaches it but its module doesn't, or the networks it reaches it from), the same network, another coin,
 * then a network the module doesn't list. CCTP covers its 19 EVM networks and Solana; USDT0 its 16 EVM deployments plus
 * the mesh.
 */
function bridgeScope(provider: "cctp" | "usdt0", coin: string, symbols: readonly string[], from: ScopeSide, to: ScopeSide): string {
  const served = (x: ScopeSide) => x.family === "evm" || SERVED_BEYOND_EVM[provider].has(x.family);
  const outside = !served(from) ? from : !served(to) ? to : null;
  if (outside) {
    const name = chainByCaip2Web(outside.caip2)?.name ?? outside.family;
    const into = outside === to ? INTO_FROM[provider]?.[to.family] : undefined;
    if (into) return !isSymbol(from, ...symbols) || !isSymbol(to, ...symbols) ? `Moves ${coin} only` : `Into ${name} from ${into} only`;
    return `${name} isn't supported here${BEYOND_MODULE[provider].has(outside.family) ? " yet" : ""}`;
  }
  if (from.caip2 === to.caip2) return "Between networks only";
  if (!isSymbol(from, ...symbols) || !isSymbol(to, ...symbols)) return `Moves ${coin} only`;
  return "Not on one of these networks";
}

/**
 * Stargate's scope for a pair it wasn't asked for, read from its own registry (`stargateRegistry`, the pins its checks
 * use): EVM only; between networks only; a pinned pool / OFT on each side (USDC, USDT, ETH and the WETH OFTs); the same
 * asset on both, with a pinned path between the two networks.
 */
function stargateScope(from: ScopeSide, to: ScopeSide): string {
  if (from.family !== "evm" || to.family !== "evm") return "EVM networks only here";
  if (from.caip2 === to.caip2) return "Between networks only";
  if (from.contract === undefined || to.contract === undefined) return "Doesn't cover this pair";
  const zero = "0x0000000000000000000000000000000000000000";
  const a = stargateRegistry.find(from.caip2, from.contract ?? zero);
  const b = stargateRegistry.find(to.caip2, to.contract ?? zero);
  if (!a || !b) return "Moves USDC, USDT and ETH only";
  if (a.assetId !== b.assetId) return "Same token on both networks only";
  return "Not between these networks";
}

/**
 * Across's scope for a pair it wasn't asked for, by the first reason that holds, read from its own route check
 * (protocol-swap2-across `acrossRouteOf`, `acrossRouteUnpriced`): EVM only; between networks only; its 17 pinned
 * networks; the same asset on both sides (USDC, USDT / USDT0, ETH / WETH, WBTC); ETH as a native coin only where the
 * SpokePool wraps it; WETH arrives as ETH; nothing into Ethereum yet.
 */
function acrossScope(from: ScopeSide, to: ScopeSide): string {
  if (from.family !== "evm" || to.family !== "evm") return "EVM networks only here";
  if (from.caip2 === to.caip2) return "Between networks only";
  if (from.contract === undefined || to.contract === undefined) return "Doesn't cover this pair";
  const route = acrossRouteOf(from.caip2, from.contract ?? ACROSS_NATIVE, to.caip2, to.contract ?? ACROSS_NATIVE);
  if ("code" in route) {
    switch (route.code) {
      case "chain-unsupported":
        return "Not on one of these networks";
      case "native-unsupported":
        return "Moves ETH as a native coin only";
      case "wrapped-native-destination":
        return "Delivers ETH, not WETH — pick ETH";
      case "pair-unsupported":
        return "Same token on both networks only";
      case "token-unsupported":
        return "Doesn't list one of these tokens";
    }
  }
  return acrossRouteUnpriced(route) ? "Not into Ethereum yet" : "Doesn't cover this pair";
}

/**
 * The lines that blame the tokens (or don't say), where an imported side is the reason a listed-only venue passed: they
 * read "Listed tokens only" then. A network line stands — a venue that can't serve these networks wouldn't serve the
 * pair with listed tokens either.
 */
const TOKEN_LINES: ReadonlySet<string> = new Set([
  "Doesn't cover this pair",
  "Doesn't list one of these tokens",
  "Moves USDC only",
  "Moves USDT only",
  "Moves USDC, USDT and ETH only",
]);

/** An imported side as a coin-only bridge reads it: no symbol, since a copy named USDC isn't USDC to CCTP. */
const unlisted = (x: ScopeSide): ScopeSide => (x.imported ? {...x, symbol: ""} : x);

/**
 * Why an enabled venue wasn't asked for this pair, in one honest line (the route list's "Not for this pair" group).
 * A venue that serves listed tokens only reads "Listed tokens only" for a token imported by its address (D39) — unless
 * its usual line names the networks, which stands (Omniston on Solana: "Doesn't cover these networks").
 * The decision itself is each provider's supportsRoute (D17); these lines only name the venue's scope, and stay
 * generic ("Doesn't cover this pair") where the answer is in a venue's token list — THORChain has no USDT on Solana,
 * for one, but the app would only be guessing which token is missing.
 */
export function venueScope(provider: string, from: ScopeSide, to: ScopeSide): string {
  if (!(from.imported || to.imported) || !LISTED_ONLY_VENUES.has(provider)) return usualScope(provider, from, to);
  const usual = usualScope(provider, unlisted(from), unlisted(to));
  return TOKEN_LINES.has(usual) ? "Listed tokens only" : usual;
}

/**
 * The 1inch and UniswapX modules take the native coin only where the token catalog lists one (D71): not on Arc, whose
 * gas coin is USDC and whose USDC is swapped as its ERC-20 (oneInchNativeSwaps; UniswapX's own uniswapXNativeOutputRefused).
 */
const nativeListed = (chain: string, provider = "oneinch"): boolean => {
  const id = Number(chain.slice("eip155:".length));
  return provider === "uniswapx" ? !uniswapXNativeOutputRefused(id, "0x0000000000000000000000000000000000000000") : oneInchNativeSwaps(id);
};
const NO_NATIVE = "Not for the native coin on this network";

/** A venue's scope line for the pair, by the first reason that holds (venueScope's, before an import's). */
function usualScope(provider: string, from: ScopeSide, to: ScopeSide): string {
  const sameNet = from.caip2 === to.caip2;
  const evm = from.family === "evm" && to.family === "evm";
  switch (provider) {
    case "uniswap":
    case "curve":
    case "balancer":
    case "fynd":
      return sameNet ? "Not on this network" : "Same-network swaps only";
    case "zeroex":
      // Same network only, on its 8 chains here (the module's seven and Monad, D51).
      if (!sameNet) return "Same-network swaps only";
      return zeroExServes(from.caip2) ? "Doesn't cover this pair" : "Not on this network";
    case "across":
      return acrossScope(from, to);
    case "cow":
      // Same network only, on its 3 chains (Ethereum, Arbitrum, Base).
      if (!sameNet) return "Same-network swaps only";
      return cowServes(from.caip2) ? "Doesn't cover this pair" : "Not on this network";
    case "oneinch_fusion":
    case "uniswapx": {
      // Same network only, token sales only (D70): an order can't sell the native coin.
      if (!sameNet) return "Same-network swaps only";
      const serves = provider === "uniswapx" ? uniswapXServes(from.caip2) : fusionServes(from.caip2);
      if (!serves) return "Not on this network";
      if (from.contract === null) return "Sells tokens only, not the native coin";
      return to.contract === null && !nativeListed(from.caip2, provider) ? NO_NATIVE : "Doesn't cover this pair";
    }
    case "oneinch":
      // Same network only, on its 15 chains (D69, D71).
      if (!sameNet) return "Same-network swaps only";
      if (!oneInchServes(from.caip2)) return "Not on this network";
      return (from.contract === null || to.contract === null) && !nativeListed(from.caip2) ? NO_NATIVE : "Doesn't cover this pair";
    case "nordstern":
      // Same network only, on its 26 chains (D72); the native coin where the catalog lists one (not Celo's, which swaps
      // as its ERC-20); native ⇄ wrapped is the Wrap venue's.
      if (!sameNet) return "Same-network swaps only";
      if (!nordsternServes(from.caip2)) return "Not on this network";
      if ((from.contract === null || to.contract === null) && !nordsternNativeSwaps(Number(from.caip2.slice("eip155:".length)))) return NO_NATIVE;
      return "Doesn't cover this pair";
    case "kyberswap":
      // Same network only, on its 18 chains; native ⇄ wrapped is the Wrap venue's.
      if (!sameNet) return "Same-network swaps only";
      return kyberServes(from.caip2) ? "Doesn't cover this pair" : "Not on this network";
    case "stargate":
      return stargateScope(from, to);
    case "wrap":
      return "Wraps only, like ETH ⇄ WETH";
    case "jupiter":
      return sameNet && from.family === "solana" ? "Doesn't list one of these tokens" : "Swaps within Solana only";
    case "cctp":
      return bridgeScope("cctp", "USDC", ["USDC"], from, to);
    case "usdt0":
      return bridgeScope("usdt0", "USDT", ["USDT", "USDT0"], from, to);
    case "relay":
      if (!evm) return "EVM networks only here";
      return sameNet ? "Between networks only" : "Not on one of these networks";
    case "lifi":
      return "Doesn't cover these networks";
    case "omniston":
      // EVM networks and TON only; its one same-network swap is TON ↔ TON; between networks it moves tokens only
      // (omnistonLazy omnistonTokenLegs).
      if (![from, to].every((x) => x.family === "evm" || x.family === "ton")) return "Doesn't cover these networks";
      if (sameNet) return from.family === "evm" ? "Between networks only" : "Doesn't cover this pair";
      return from.contract === null || to.contract === null ? "Tokens only between networks" : "Doesn't cover this pair";
    case "layerswap":
      // Between networks only; from EVM (its Depository), Solana or TON here (D64: Tron and Bitcoin sources stay off).
      if (sameNet) return "Between networks only";
      if (!["evm", "solana", "ton"].includes(from.family)) return `Not from ${chainByCaip2Web(from.caip2)?.name ?? from.family} here`;
      return "Doesn't cover this pair";
    case "symbiosis":
      // Its chain table has no Solana (EVM, Tron, TON, Bitcoin); it never swaps within one network.
      if (from.family === "solana" || to.family === "solana") return "Solana isn't supported here";
      return sameNet ? "Between networks only" : "Doesn't cover this pair";
  }
  return sameNet && !SAME_CHAIN_VENUES.has(provider) ? "Between networks only" : "Doesn't cover this pair";
}
