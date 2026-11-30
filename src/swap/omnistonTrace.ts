/**
 * Omniston's diagnostics (D62): the package's trace events and the page's validator refusals, bounded, in memory
 * since this page loaded (the package never puts a secret in them). Kept outside the lazy Omniston chunk so the
 * status screen can offer them without loading it. Omniston's HTLC only delivers once this page discloses the secret,
 * so "why is it still pending / why was it refunded" is answered here: a `disclosure-skipped` gate, a validator's
 * refusal, an order the feed never showed.
 */
import type {SwapRecord} from "../contracts/activity";

const MAX_LINES = 200;
const lines: string[] = [];

/** One trace line (omniston.ts); also to the console, as before. */
export function omnistonLog(line: string): void {
  lines.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (lines.length > MAX_LINES) lines.shift();
  console.debug(line);
}

/** The trace so far (tests, diagnostics). */
export const omnistonTrace = (): readonly string[] => lines;

/** What "Copy diagnostics" copies for an Omniston swap: the record's own fields, then the trace since page load. */
export function omnistonDiagnostics(r: Pick<SwapRecord, "id" | "provider" | "status" | "createdAt" | "updatedAt" | "sourceHash" | "stage">, version = import.meta.env.VITE_APP_VERSION): string {
  return [
    "cp0x Swap — Omniston diagnostics",
    `app ${version ?? "dev"} · copied ${new Date().toISOString()}`,
    `swap ${r.id}`,
    `status ${r.status}${r.stage ? ` (${r.stage})` : ""} · started ${new Date(r.createdAt).toISOString()} · updated ${new Date(r.updatedAt).toISOString()}`,
    r.sourceHash ? `source tx ${r.sourceHash}` : "source tx —",
    `trace since this page loaded (${lines.length} lines):`,
    ...(lines.length ? lines : ["(empty — the page was reloaded since, or Omniston wasn't asked yet; Refresh status, then copy again)"]),
  ].join("\n");
}
