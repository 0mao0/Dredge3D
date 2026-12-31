export type Rgb01 = [number, number, number];

/** 常用海域水色预设：成对给出水上体色与水下散射色调，保证跨水线色彩协调。 */
export interface WaterColorPreset {
  readonly id: string;
  readonly label: string;
  readonly bodyColor: Rgb01;
  readonly underwaterTint: Rgb01;
}

export const WATER_COLOR_PRESETS: ReadonlyArray<WaterColorPreset> = [
  { id: "clear", label: "清碧", bodyColor: [0.020, 0.195, 0.260], underwaterTint: [0.04, 0.42, 0.66] },
  { id: "deep", label: "深蓝", bodyColor: [0.010, 0.085, 0.195], underwaterTint: [0.02, 0.24, 0.58] },
  { id: "lagoon", label: "浅翠", bodyColor: [0.035, 0.285, 0.290], underwaterTint: [0.07, 0.52, 0.54] },
  { id: "estuary", label: "河口", bodyColor: [0.105, 0.190, 0.155], underwaterTint: [0.16, 0.34, 0.28] },
  { id: "silt", label: "泥沙", bodyColor: [0.225, 0.205, 0.130], underwaterTint: [0.30, 0.29, 0.18] },
];

/** 将归一化 RGB（0..1）编码为 #rrggbb 供原生取色器显示。 */
export function rgb01ToHex(rgb: readonly [number, number, number]): string {
  const channel = (v: number) => {
    const clamped = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
    return Math.round(clamped * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(rgb[0])}${channel(rgb[1])}${channel(rgb[2])}`;
}

/** 将 #rrggbb 字符串解码为归一化 RGB（0..1）；格式非法时返回 null。 */
export function hexToRgb01(hex: string): Rgb01 | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const raw = match[1];
  const part = (offset: number) => Number((parseInt(raw.slice(offset, offset + 2), 16) / 255).toFixed(3));
  return [part(0), part(2), part(4)];
}

/** 判断当前水上体色是否与某个预设接近（用于高亮当前预设按钮）。 */
export function matchWaterColorPreset(bodyColor: readonly [number, number, number]): string | null {
  for (const preset of WATER_COLOR_PRESETS) {
    const diff = Math.max(
      Math.abs(bodyColor[0] - preset.bodyColor[0]),
      Math.abs(bodyColor[1] - preset.bodyColor[1]),
      Math.abs(bodyColor[2] - preset.bodyColor[2]),
    );
    if (diff <= 0.008) return preset.id;
  }
  return null;
}
