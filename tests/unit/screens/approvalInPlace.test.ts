import {describe, expect, it} from "vitest";
import {approvalSkipped} from "../../../src/screens/review/approvalInPlace";

describe("approvalSkipped (D55): what the engine will do with the allowance in place", () => {
  it("exactly the input: no approval in either mode", () => {
    expect(approvalSkipped(100n, 100n, false)).toBe(true);
    expect(approvalSkipped(100n, 100n, true)).toBe(true);
  });
  it("above the input: no approval only when reuse is on", () => {
    expect(approvalSkipped(500n, 100n, true)).toBe(true);
    expect(approvalSkipped(500n, 100n, false)).toBe(false);
  });
  it("below the input: always an approval", () => {
    expect(approvalSkipped(99n, 100n, true)).toBe(false);
    expect(approvalSkipped(0n, 100n, true)).toBe(false);
  });
});
