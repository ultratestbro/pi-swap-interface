// D62: Omniston's diagnostics — bounded, copied with the record's own fields.
import {describe, expect, it, vi} from "vitest";
import {omnistonDiagnostics, omnistonLog, omnistonTrace} from "../../../src/swap/omnistonTrace";

describe("Omniston diagnostics (D62)", () => {
  it("keeps the last 200 lines and copies them after the record's fields", () => {
    vi.spyOn(console, "debug").mockImplementation(() => {});
    const r = {id: "awk1.omniston.q1", provider: "omniston", status: "pending" as const, createdAt: 0, updatedAt: 1000, sourceHash: "0xabc"};
    expect(omnistonDiagnostics(r, "1.2.3")).toMatch(/\(empty/);
    for (let i = 0; i < 205; i++) omnistonLog(`[omniston] disclosure-skipped {"i":${i}}`);
    expect(omnistonTrace()).toHaveLength(200);
    expect(omnistonTrace()[0]).toMatch(/"i":5\}$/);
    const text = omnistonDiagnostics(r, "1.2.3");
    expect(text).toContain("app 1.2.3");
    expect(text).toContain("swap awk1.omniston.q1");
    expect(text).toContain("source tx 0xabc");
    expect(text).toContain("trace since this page loaded (200 lines):");
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/"i":204\}$/);
  });
});
