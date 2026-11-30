/**
 * The slippage the viewer chose per token pair (D58): a pair set to a custom slippage gets it back when it is picked
 * again, instead of falling back to Auto. A localStorage convenience (D16) like the other `cp0x.swap.*` keys — every
 * access guarded, memory only on an IPFS path gateway (D8: every site there shares this origin's storage).
 *
 * One entry per pair in either direction: DRV → USDC and USDC → DRV on Ethereum share it (the same pools, the same
 * thin liquidity), keyed by the two token keys (`<slug>:<contract | native>`, D4) sorted, so a cross-network pair is
 * a pair too. Newest first, at most SLIPPAGE_MEMORY_CAP: the oldest is dropped. Auto is no entry — choosing Auto again
 * forgets the pair. No React; the form reads it when its pair changes (useSwapForm).
 */
import {isSharedOriginPath} from "./runtime";

/** localStorage key: JSON `[pairKey, bps][]`, newest first. */
export const SLIPPAGE_MEMORY_KEY = "cp0x.swap.slippage.v1";
/** At most this many pairs are remembered; the oldest go first. */
export const SLIPPAGE_MEMORY_CAP = 50;
/** The bounds the slippage sheet accepts (0.01 %–50 %); anything else read back is dropped. */
const MIN_BPS = 1;
const MAX_BPS = 5000;
const KEY_MAX = 300;

type Entry = readonly [pair: string, bps: number];

/** The pair's entry key, the same in both directions. */
export const slippagePairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

const validBps = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= MIN_BPS && v <= MAX_BPS;

/** The stored list, held to the rules again: well-formed entries, valid slippage, no duplicates, at most the cap. */
export function parseSlippageMemory(raw: unknown): Entry[] {
  if (!Array.isArray(raw)) return [];
  const out: Entry[] = [];
  const seen = new Set<string>();
  for (const e of raw as unknown[]) {
    if (out.length >= SLIPPAGE_MEMORY_CAP) break;
    if (!Array.isArray(e) || e.length !== 2) continue;
    const [pair, bps] = e as unknown[];
    if (typeof pair !== "string" || !pair.includes("|") || pair.length > KEY_MAX || !validBps(bps) || seen.has(pair)) continue;
    seen.add(pair);
    out.push([pair, bps]);
  }
  return out;
}

const memoryOnly = (): boolean => typeof window === "undefined" || isSharedOriginPath(window.location?.pathname);

/** This page's copy: read once from storage, written through on every change. */
let cache: Entry[] | null = null;

function load(): Entry[] {
  if (memoryOnly()) return [];
  try {
    const raw = globalThis.localStorage?.getItem(SLIPPAGE_MEMORY_KEY);
    return raw ? parseSlippageMemory(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function commit(next: Entry[]): void {
  cache = next;
  if (memoryOnly()) return;
  try {
    if (next.length) globalThis.localStorage?.setItem(SLIPPAGE_MEMORY_KEY, JSON.stringify(next));
    else globalThis.localStorage?.removeItem(SLIPPAGE_MEMORY_KEY);
  } catch {
    // Storage full or blocked: the choice still holds for this page.
  }
}

/** The custom slippage remembered for the pair a ↔ b (token keys), or null: Auto. */
export function rememberedSlippage(a: string, b: string): number | null {
  const pair = slippagePairKey(a, b);
  return (cache ??= load()).find(([p]) => p === pair)?.[1] ?? null;
}

/** Remember the pair's custom slippage (it moves to the newest), or forget it with null (Auto). */
export function rememberSlippage(a: string, b: string, bps: number | null): void {
  if (bps !== null && !validBps(bps)) return;
  const pair = slippagePairKey(a, b);
  // Another tab may have written since this page last read: start from storage (from this page's copy on a gateway).
  const base = (memoryOnly() ? (cache ?? []) : load()).filter(([p]) => p !== pair);
  commit(bps === null ? base : [[pair, bps] as const, ...base].slice(0, SLIPPAGE_MEMORY_CAP));
}

/** Tests only: forget this page's copy (the next read loads storage again). */
export function resetSlippageMemory(): void {
  cache = null;
}
