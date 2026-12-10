/**
 * Routes that would lose most of the swap to thin pools never reach the list (D50; owner 2026-11-26 after 62 000 MON →
 * AUSD on Monad: Uniswap v3's pools there quoted 1.13 AUSD for ≈ $720 — a 99.8% price impact — shown as an ordinary
 * route next to LI.FI's 718.66).
 *
 * A quote is left out, as a refusal of its venue filed under "amount" ("Loses 99.8% to price impact"), when either
 *   - the venue's own price impact (`providerData.priceImpactBps`, Uniswap's quoter probe) is MAX_IMPACT_BPS or more, or
 *   - priced at the page's spot prices, it delivers MAX_LOSS_PCT or more under what is paid AND another route of the
 *     same round delivers MAX_LOSS_PCT more (router `quoteValues`): a small swap whose every route pays fees well
 *     above 5% keeps its routes — only one that is that much worse than another is dropped.
 * Never a route of a venue that measures nothing and has no priced alternative: nothing is hidden on a guess.
 *
 * An order venue's quote too far ABOVE the market is left out the same way (D63; owner 2026-11-30 after CoW's orderbook
 * quoted 2.4 DAI → 2.436–2.458 USDC while every other route paid ≈ 2.40: the signed orders' floors sat above what any
 * solver would pay, and they hung "in progress" until they expired unfilled). A route of ORDER_VENUES (its quote
 * becomes a signed order with that floor, filled only if a solver meets it) is filed under "amount" ("Quotes 1.5% above
 * the market") when it pays MAX_ORDER_LEAD_PCT or more over the best route of another venue in the same round — the
 * same output token and amount, so the raw amounts compare. Not without such a route: nothing to measure it against.
 */
import {quoteValues} from "@anywalletkit/protocol-swap2-router/value";
import type {Swap2Refusal} from "@anywalletkit/protocol-swap2-core/errors";
import type {Quote, QuoteParams} from "@anywalletkit/protocol-swap2-core/types";

/** The venue's own price impact from which a route is left out: 5%. */
export const MAX_IMPACT_BPS = 500;
/** The value lost (and the better route's lead) from which a route is left out, in percent. */
export const MAX_LOSS_PCT = 5;

/** Venues whose quote becomes a signed order (a floor a solver must meet), not a transaction that runs as simulated. */
export const ORDER_VENUES: ReadonlySet<string> = new Set(["cow", "oneinch_fusion", "uniswapx"]);
/** An order venue's lead over the best other route from which its route is left out, in percent. */
export const MAX_ORDER_LEAD_PCT = 1;

/** The refusal text an order venue's route is filed under when it quotes far above the rest (refusals.ts reads it). */
export const aboveMarketText = (provider: string, pct: number): string =>
  `${provider}: quotes ${pct.toFixed(1)}% above every other route — an order at that price would likely never be filled`;

/** How far (in percent) `q` pays above the best route of another venue among `quotes`, or null with none to compare. */
function leadPct(q: Quote, quotes: readonly Quote[]): number | null {
  let best = 0n;
  for (const o of quotes) {
    if (o.provider === q.provider) continue;
    try {
      const v = BigInt(o.destAmount);
      if (v > best) best = v;
    } catch {
      // an unreadable amount compares with nothing
    }
  }
  if (best <= 0n) return null;
  try {
    return Number(((BigInt(q.destAmount) - best) * 10_000n) / best) / 100;
  } catch {
    return null;
  }
}

/** The refusal text a left-out route is filed under (refusals.ts reads "loses N% … price impact"). */
export const lossText = (provider: string, pct: number): string =>
  `${provider}: loses ${pct >= 99.95 ? "99.9" : pct.toFixed(1)}% of the value to price impact — its pools are too thin for this amount`;

/** The venue's own price impact in bps, when it reports a finite one. */
function impactBps(q: Pick<Quote, "providerData">): number | null {
  const raw = (q.providerData as Record<string, unknown> | undefined)?.priceImpactBps;
  const n = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** The quotes worth showing, and a refusal per quote left out. `prices` (symbol → USD) may be missing or empty. */
export function dropLossy<Q extends Quote>(
  quotes: readonly Q[],
  params: Pick<QuoteParams, "sourceChain" | "sourceToken" | "destChain" | "destToken" | "amountIn">,
  prices?: Readonly<Record<string, number>>,
): {kept: Q[]; dropped: Swap2Refusal[]} {
  if (!quotes.length) return {kept: [], dropped: []};
  const values = prices && Object.keys(prices).length ? quoteValues(prices, params, quotes, {betterByPct: MAX_LOSS_PCT}) : [];
  const kept: Q[] = [];
  const dropped: Swap2Refusal[] = [];
  quotes.forEach((q, i) => {
    const bps = impactBps(q);
    const v = values[i];
    const lost =
      bps !== null && bps >= MAX_IMPACT_BPS
        ? bps / 100
        : v && v.lossPct !== null && v.lossPct >= MAX_LOSS_PCT && v.betterAlternative && v.betterAlternative.byPct >= MAX_LOSS_PCT
          ? v.lossPct
          : null;
    const lead = lost === null && ORDER_VENUES.has(q.provider) ? leadPct(q, quotes) : null;
    if (lost !== null) dropped.push({provider: q.provider, message: lossText(q.provider, lost), reason: "insufficient_liquidity"});
    else if (lead !== null && lead >= MAX_ORDER_LEAD_PCT) dropped.push({provider: q.provider, message: aboveMarketText(q.provider, lead)});
    else kept.push(q);
  });
  return {kept, dropped};
}

/** What `retagKept` reads of a ranked quote (router `RankedQuote`). */
type Tagged = {tags: ("best" | "fastest")[]; relativeValue: number; minDestAmount: string; etaSeconds: number | null};

/**
 * The router's tags again, among the routes `dropLossy` kept, when a dropped route carried one (owner 2026-12-10:
 * USDC → NVDAc on Base, KyberSwap's quote said 6.5% price impact from a wrong USD price, was left out with its "best",
 * and the list showed no Best and no Fastest). The router's own rules: "best" = the highest value (relativeValue, the
 * net USD or the guaranteed output), the faster on an exact tie; "fastest" = the lowest known ETA, the better value on a
 * tie. A tag no dropped route carried stays where the router put it.
 */
export function retagKept<Q extends Tagged>(quotes: readonly Q[], kept: readonly Q[]): Q[] {
  const lost = new Set(quotes.filter((q) => !kept.includes(q)).flatMap((q) => q.tags));
  if (!lost.size || !kept.length) return [...kept];
  const eta = (q: Q) => q.etaSeconds ?? Infinity;
  const value = (a: Q, b: Q) => a.relativeValue - b.relativeValue || (BigInt(a.minDestAmount) > BigInt(b.minDestAmount) ? 1 : BigInt(a.minDestAmount) < BigInt(b.minDestAmount) ? -1 : 0);
  const best = lost.has("best") ? kept.reduce((a, b) => (value(b, a) > 0 || (value(b, a) === 0 && eta(b) < eta(a)) ? b : a)) : null;
  const timed = kept.filter((q) => q.etaSeconds !== null);
  const fastest = lost.has("fastest") && timed.length ? timed.reduce((a, b) => (eta(b) < eta(a) || (eta(b) === eta(a) && value(b, a) > 0) ? b : a)) : null;
  return kept.map((q) => {
    const tags = q.tags.filter((t) => !lost.has(t));
    if (q === best) tags.unshift("best");
    if (q === fastest) tags.push("fastest");
    return tags.length === q.tags.length && tags.every((t, i) => t === q.tags[i]) ? q : {...q, tags};
  });
}
