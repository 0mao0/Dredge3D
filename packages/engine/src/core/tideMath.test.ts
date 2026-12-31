import { describe, expect, it } from "vitest";
import { tideDeltaM } from "./tideMath";
import type { TideTableSpec } from "./repo";

const base: TideTableSpec = {
  projectId: "t",
  epochMs: 0,
  datumOffsetM: 0.25,
  cycleHours: 12.4206,
  z0Cm: 200,
  constituents: [],
  residualsCm: [],
};

describe("tideDeltaM", () => {
  it("treats an empty residual table as still water instead of producing NaN", () => {
    const v = tideDeltaM(3.6e6, base);
    expect(Number.isFinite(v)).toBe(true);
    expect(v).toBeCloseTo(2 - 0.25, 10);
  });

  it("applies constituents and interpolated residuals when present", () => {
    const table: TideTableSpec = {
      ...base,
      datumOffsetM: 0,
      z0Cm: 100,
      constituents: [{ a: 50, w: 30, p: 0 }],
      residualsCm: [0, 100],
    };
    const v = tideDeltaM(0, table);
    // 1.00 m + 0.5·cos(0) + 0 cm residual = 1.5 m
    expect(v).toBeCloseTo(1.5, 10);
    const later = tideDeltaM((table.cycleHours / 2) * 3.6e6, table);
    expect(Number.isFinite(later)).toBe(true);
  });
});
