import { booleanField, numberField, panelDefaults, recordField } from "../../core/defaultOverrides";
import type { WaterTunables } from "./surface";
import type { UnderwaterTunables } from "./underwater";

export type UnderwaterColorDefaults = Pick<
  UnderwaterTunables,
  "abs" | "murk" | "exposure" | "shafts" | "caustics" | "snow" | "tint" | "eta" | "surfaceRipple" | "skyGain" | "tirContrast"
>;

export function validateWaterDefaults(raw: unknown, fallback: WaterTunables): WaterTunables | null {
  const value = recordField(raw);
  if (!value) return null;
  const color = Array.isArray(value.bodyColor) ? value.bodyColor : [];
  return {
    level: value.level === null
      ? null
      : typeof value.level === "number" && Number.isFinite(value.level) && value.level >= -2 && value.level <= 6
        ? value.level
        : fallback.level,
    waveScale: numberField(value.waveScale, fallback.waveScale, 0, 3),
    fresCap: numberField(value.fresCap, fallback.fresCap, 0.3, 1),
    alphaFloor: numberField(value.alphaFloor, fallback.alphaFloor, 0, 1),
    bodyColor: [
      numberField(color[0], fallback.bodyColor[0], 0, 1),
      numberField(color[1], fallback.bodyColor[1], 0, 1),
      numberField(color[2], fallback.bodyColor[2], 0, 1),
    ],
    normalTile: numberField(value.normalTile, fallback.normalTile, 16, 8192),
    foam: numberField(value.foam, fallback.foam, 0, 0.5),
    fft: booleanField(value.fft, fallback.fft),
    fftDisp: booleanField(value.fftDisp, fallback.fftDisp),
    env: booleanField(value.env, fallback.env),
    dikeBed: booleanField(value.dikeBed, fallback.dikeBed),
    bed: booleanField(value.bed, fallback.bed),
  };
}

export function readWaterDefaults(fallback: WaterTunables): WaterTunables | null {
  return panelDefaults.read("water", (value) => validateWaterDefaults(value, fallback));
}

export function writeWaterDefaults(value: WaterTunables): boolean {
  return panelDefaults.write("water", value);
}

export function clearWaterDefaults(): boolean {
  return panelDefaults.clear("water");
}

/** 校验并还原用户保存的水下光学与水下色调默认覆盖项。 */
export function validateUnderwaterDefaults(
  raw: unknown,
  fallback: UnderwaterColorDefaults,
): UnderwaterColorDefaults | null {
  const value = recordField(raw);
  if (!value) return null;
  const tint = Array.isArray(value.tint) ? value.tint : [];
  return {
    abs: numberField(value.abs, fallback.abs, 0.2, 2.5),
    murk: numberField(value.murk, fallback.murk, 0, 1.5),
    exposure: numberField(value.exposure, fallback.exposure, 0.8, 3),
    shafts: numberField(value.shafts, fallback.shafts, 0, 5),
    caustics: numberField(value.caustics, fallback.caustics, 0, 2),
    snow: numberField(value.snow, fallback.snow, 0, 1.5),
    tint: [
      numberField(tint[0], fallback.tint[0], 0, 1),
      numberField(tint[1], fallback.tint[1], 0, 1),
      numberField(tint[2], fallback.tint[2], 0, 1),
    ],
    eta: numberField(value.eta, fallback.eta, 1.05, 1.6),
    surfaceRipple: numberField(value.surfaceRipple, fallback.surfaceRipple, 0, 2.5),
    skyGain: numberField(value.skyGain, fallback.skyGain, 0.4, 2.4),
    tirContrast: numberField(value.tirContrast, fallback.tirContrast, 0, 2.2),
  };
}

export function readUnderwaterDefaults(fallback: UnderwaterColorDefaults): UnderwaterColorDefaults | null {
  return panelDefaults.read("underwater", (value) => validateUnderwaterDefaults(value, fallback));
}

export function writeUnderwaterDefaults(value: UnderwaterColorDefaults): boolean {
  return panelDefaults.write("underwater", value);
}

export function clearUnderwaterDefaults(): boolean {
  return panelDefaults.clear("underwater");
}
