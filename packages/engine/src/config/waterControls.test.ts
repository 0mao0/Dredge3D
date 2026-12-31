import { describe, expect, it } from "vitest";
import { UNDERWATER_CONTROLS, WATER_CONTROLS, waterControl } from "./waterControls";
import type { UnderwaterColorDefaults } from "../layers/water/defaultOverride";
import type { WaterTunables } from "../layers/water/surface";

/** 只取键集做覆盖校验，数值本身不参与断言。 */
const WATER_SAMPLE: WaterTunables = {
  level: null, waveScale: 1, fresCap: 0.68, alphaFloor: 0.36,
  bodyColor: [0.014, 0.185, 0.265], normalTile: 512,
  fft: true, fftDisp: true, env: true, dikeBed: true, bed: true, foam: 0,
};
const UNDERWATER_SAMPLE: UnderwaterColorDefaults = {
  abs: 1, murk: 1, exposure: 1, shafts: 0, caustics: 1, snow: 0, tint: [0, 0, 0],
  eta: 1.333, surfaceRipple: 1, skyGain: 1.18, tirContrast: 1,
};

describe("waterControls schema", () => {
  it("水上 12 项与 WaterTunables 键集完全一致", () => {
    const keys = WATER_CONTROLS.filter((c) => c.scope === "water").map((c) => c.key).sort();
    expect(keys).toEqual(Object.keys(WATER_SAMPLE).sort());
  });
  it("水下 11 项与 UnderwaterColorDefaults 键集完全一致", () => {
    const keys = UNDERWATER_CONTROLS.map((c) => c.key).sort();
    expect(keys).toEqual(Object.keys(UNDERWATER_SAMPLE).sort());
  });
  it("取色器只指向两个颜色字段", () => {
    const colors = [...WATER_CONTROLS, ...UNDERWATER_CONTROLS]
      .filter((c) => c.kind === "color").map((c) => c.key);
    expect(colors).toEqual(["bodyColor", "tint"]);
  });
  it("waterControl 按 scope+key 查找", () => {
    expect(waterControl("water", "foam")?.label).toBe("泡沫强度");
    expect(waterControl("underwater", "tint")?.kind).toBe("color");
    expect(waterControl("water", "nope")).toBeUndefined();
  });
});