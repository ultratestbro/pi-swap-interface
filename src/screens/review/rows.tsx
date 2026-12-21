/**
 * The review card's rows (mobile app/swap/review.tsx L232-288 + the web's
 * trust and refund rows): everything Confirm authorizes, built from the
 * request and the live route. One line per row where it fits (D34): the
 * secondary fact sits dim on the value's line, an explanation behind the
 * row's info mark (focusable, so a keyboard or a tap opens it too) — never a
 * fact. Pure apart from the logo and badge elements.
 */
import type { SwapToken } from "../../contracts/domain";
import type { QuoteRequest, WebRoute } from "../../contracts/routes";
import type { ReviewRow } from "../../contracts/ui";
import { formatUsd, shortAddress } from "../../catalog";
import {
  FLOOR_TOLERANCE_BPS,
  ORDER_VENUES,
  PERMIT2_VENUES,
  TWO_PHASE,
  etaLabel,
  formatRate,
  gasBound,
  impliedSlippagePct,
  pairAutoSlippageBps,
  providerName,
  rate,
  routeFloor,
  routeName,
  usdOf,
} from "../../swap";
import { ProviderLogo, VenueBadge, venueTrustText } from "../../ui";
import { bpsLabel } from "../form/FormParts";
import { amountText } from "../labels";

export interface ReviewRowsInput {
  req: QuoteRequest;
  route: WebRoute;
  /** The pay token as it is now (live balance and price). */
  from: SwapToken;
  to: SwapToken;
  /** The pay chain's native coin (gas, bridge fee). */
  native: { symbol: string; decimals: number } | undefined;
  /** "Auto slippage 0.5%" / "Slippage 1%" (the minimum's tip; its note is the percentage, from req.slippageBps). */
  slippage: string;
  /** An allowance already in place that the swap spends from with no approval (D55, approvalInPlace.ts). */
  approved?: bigint | null;
}

/** Is the payout address the connected wallet's own on that family? */
export const paysToOwn = (req: QuoteRequest): boolean =>
  req.to.owner !== null &&
  (req.to.family === "evm"
    ? req.recipient.toLowerCase() === req.to.owner.toLowerCase()
    : req.recipient === req.to.owner);

/** Paid out to the very address it is paid from (an EVM wallet across EVM chains, or a same-chain swap). */
const samePayer = (req: QuoteRequest): boolean =>
  req.from.family === req.to.family &&
  (req.to.family === "evm"
    ? req.recipient.toLowerCase() === req.refundAddress.toLowerCase()
    : req.recipient === req.refundAddress);

export function reviewRows({
  req,
  route,
  from,
  to,
  native,
  slippage,
  approved,
}: ReviewRowsInput): ReviewRow[] {
  const qr = from.payMode === "deposit";
  const payUsd = usdOf(req.amountIn, from.decimals, from.priceUsd);
  const outUsd = usdOf(route.destAmount, to.decimals, to.priceUsd);
  const r = rate(req.amountIn, from.decimals, route.destAmount, to.decimals);
  const nativeSymbol = native?.symbol ?? "the native coin";
  const cross = from.caip2 !== to.caip2;
  // A custom slippage under the pair's auto one (2026-12-05: Fynd #6 at 0.01 % reverted when WETH → wstETH moved 0.06 %).
  const autoBps = pairAutoSlippageBps(from, to);
  const tight = req.slippageBps < autoBps;
  const name = providerName(route.provider);
  const eta = etaLabel(route.etaSeconds);
  // The route by its name ("Circle CCTP · Standard", D47); the trust badge and its text speak of the venue.
  const title = routeName(route.provider, route.routeId);
  // CCTP between EVM and Solana (D73): a claim on Solana is a Solana transaction the paying wallet sends (its fee plus
  // the rent of the accounts it opens); a burn from Solana writes its message into a new account whose rent stays locked.
  const cctpIntoSolana = route.provider === "cctp" && cross && to.family === "solana";
  const cctpFromSolana = route.provider === "cctp" && cross && from.family === "solana";
  const routeNote = [
    eta === "—" ? null : eta,
    TWO_PHASE.has(route.provider) && cross ? (cctpIntoSolana ? "claim on arrival, up to 0.003 SOL" : "claim on arrival") : null,
    route.limitOrder ? `via a ${name} limit order` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return [
    {
      k: "You pay",
      v: amountText(req.amountIn, from.decimals, from.symbol),
      ...(payUsd !== undefined ? { note: formatUsd(payUsd) } : {}),
      testId: "swap-review-pay",
    },
    {
      k: "You receive",
      v: `≈ ${amountText(route.destAmount, to.decimals, to.symbol)}`,
      ...(outUsd !== undefined ? { note: formatUsd(outUsd) } : {}),
      testId: "swap-review-receive",
    },
    {
      k: "Minimum received",
      v: amountText(routeFloor(route), to.decimals, to.symbol),
      note: tight ? `${bpsLabel(req.slippageBps)} + margin · below auto ${bpsLabel(autoBps)}` : `${bpsLabel(req.slippageBps)} + margin`,
      // The venue's own minimum is `slippage` under the quote; the enforced floor is a further margin below it.
      tip: `${slippage} + ${bpsLabel(route.floorBps ?? Number(FLOOR_TOLERANCE_BPS))} margin · quoted ${impliedSlippagePct(route.destAmount, route.minDestAmount).toFixed(2)}%. The swap is refused if it would deliver less.${tight ? ` That is below this pair's automatic ${bpsLabel(autoBps)}: if the price moves more before the block, the swap reverts and the network fee is still paid.` : ""}`,
      ...(tight ? { color: "var(--amber)" } : {}),
      testId: "swap-review-min",
    },
    {
      k: "Rate",
      v: r !== null ? `1 ${from.symbol} = ${formatRate(r)} ${to.symbol}` : "—",
    },
    {
      k: "Route",
      v: title,
      icon: <ProviderLogo provider={route.provider} size={18} />,
      // Who quoted it (contracts, a node, the venue's API) is the badge; what that means, its tooltip on hover and the
      // row's info mark — the badge itself isn't focusable, and touch has no hover.
      badge: (
        <VenueBadge
          trust={route.trust}
          providerName={name}
          chainName={from.chainName}
        />
      ),
      tip: venueTrustText(route.trust, name, from.chainName),
      ...(routeNote ? { note: routeNote } : {}),
      testId: "swap-review-route",
    },
    {
      k: "Fees",
      v: route.feeUsd > 0 ? formatUsd(route.feeUsd) : "In the price",
      note: cctpFromSolana
        ? `+ network fee and ≈ 0.0015 ${nativeSymbol} rent that stays locked`
        : route.gasUsd !== null
          ? `+ ${gasBound(route.gasUsd, route.gasEstimated)} in ${nativeSymbol}`
          : route.gasless
            ? "no gas — a solver sends it"
            : `+ network fee in ${nativeSymbol}`,
      ...(cctpFromSolana
        ? {
            tip: "CCTP's burn from Solana writes its message into a new account, and your wallet pays its rent (about 0.0015 SOL). Circle lets the sender reclaim it 5 days after the burn; this page doesn't do that step.",
          }
        : {}),
      testId: "swap-review-fees",
    },
    ...(route.nativeFee > 0n && native
      ? [
          {
            k: "Bridge fee",
            v: amountText(route.nativeFee, native.decimals, native.symbol),
            note: "on top of the amount",
          },
        ]
      : []),
    ...(qr
      ? []
      : [
          {
            k: "Approval",
            v: route.approvalSpender
              ? approved != null
                ? "Already approved"
                : route.gasless?.permit
                  ? `Signed permit, ${amountText(req.amountIn, from.decimals, from.symbol)}`
                  : route.provider === "cow" || route.provider === "uniswapx"
                    ? // A CoW or Permit2 allowance also covers the wallet's other open orders of this token (D48, D70).
                      `${amountText(req.amountIn, from.decimals, from.symbol)} + your open ${route.provider === "cow" ? "CoW" : "UniswapX"} orders`
                    : `Exact ${amountText(req.amountIn, from.decimals, from.symbol)}`
              : "Not needed",
            // 0x (D38): the allowance goes to Permit2 only, and a one-time signature for exactly this amount spends it.
            ...(route.approvalSpender
              ? {
                  note:
                    approved != null
                      ? `${approved >= 1n << 255n ? `your unlimited ${from.symbol} approval` : `your approval of ${amountText(approved, from.decimals, from.symbol)}`} covers it — spender ${shortAddress(route.approvalSpender, 8, 6)}`
                      : PERMIT2_VENUES.has(route.provider)
                        ? `Permit2 ${shortAddress(route.approvalSpender, 8, 6)} + a one-time signature`
                        : route.provider === "uniswapx"
                          ? `Permit2 ${shortAddress(route.approvalSpender, 8, 6)}, then one order signature`
                          : route.provider === "oneinch_fusion"
                            ? `1inch router ${shortAddress(route.approvalSpender, 8, 6)} — spent only when the order fills`
                            : ORDER_VENUES.has(route.provider)
                          ? route.gasless?.permit
                            ? `CoW vault relayer ${shortAddress(route.approvalSpender, 8, 6)}, no transaction`
                            : `CoW vault relayer ${shortAddress(route.approvalSpender, 8, 6)} — or a gas-free permit`
                          : `spender ${shortAddress(route.approvalSpender, 8, 6)}`,
                }
              : {}),
            testId: "swap-review-approval",
          },
        ]),
    ...addressRows(req, qr, cross),
  ];
}

/** Where it is paid from (or refunded to) and where it goes; one "From / To" row when that is the same address. */
function addressRows(
  req: QuoteRequest,
  qr: boolean,
  cross: boolean,
): ReviewRow[] {
  const { from, to } = req;
  const own = paysToOwn(req);
  const payer = shortAddress(req.refundAddress, 8, 6);
  const toRow: ReviewRow = own
    ? {
        k: "To",
        v: shortAddress(req.recipient, 8, 6),
        note: `your ${to.chainName} address`,
        testId: "swap-review-to",
      }
    : {
        k: "To",
        v: shortAddress(req.recipient, 8, 6),
        note: to.owner ? "not this wallet" : "the address you entered",
        color: "var(--amber)",
        testId: "swap-review-to",
      };
  if (qr)
    return [
      {
        k: "Refund to",
        v: payer,
        note: "refunds go here",
        testId: "swap-review-refund",
      },
      toRow,
    ];
  if (own && samePayer(req))
    return [
      {
        k: "From / To",
        v: payer,
        note: cross ? "yours on both chains" : "your address",
        testId: "swap-review-to",
      },
    ];
  return [
    { k: "From", v: payer, note: `your ${from.chainName} address` },
    toRow,
  ];
}
