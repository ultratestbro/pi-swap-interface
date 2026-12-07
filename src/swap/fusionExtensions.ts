/**
 * 1inch Fusion's order extensions as this page's Fusion provider built them (D70 patch). The engine's plan carries the
 * order's typed data but not its extension (swap2-core 0.20.0 `typed-order` has `typedData` only), and behind a
 * settlement the extension names who is paid. The page's own provider hands the extension out with its build
 * (`UnsignedTx.orderExtension`); it is kept here by the exact typed data, so the gate can re-run the module's
 * `checkFusionOrder` on the order it is asked to sign. The order's salt commits to its extension (checked there), so
 * an extension that isn't the order's own is refused. Page memory only; a few minutes' worth.
 */
const MAX = 64;
const kept = new Map<string, string>();

export function rememberFusionExtension(typedData: string, extension: string): void {
  kept.delete(typedData);
  kept.set(typedData, extension);
  while (kept.size > MAX) kept.delete(kept.keys().next().value!);
}

/** The extension the page's Fusion provider built with this exact typed data, or undefined. */
export const fusionExtensionOf = (typedData: string): string | undefined => kept.get(typedData);
