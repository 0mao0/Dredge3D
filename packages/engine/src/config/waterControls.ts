export type WaterScope = "water" | "underwater";
export type WaterGroup = "water" | "underwater";

/** 显示依赖：同 scope 内某键等于 equals 时才显示该行（如谱顶点位移跟 FFT 开关联动）。 */
export interface WaterVisibleWhen {
  scope: WaterScope;
  key: string;
  equals: number;
}

export interface WaterRangeControl {
  scope: WaterScope;
  group: WaterGroup;
  key: string;
  label: string;
  kind: "range";
  min: number;
  max: number;
  step: number;
  precision: number;
  unit?: string;
  displayScale?: number;
  commit?: "input" | "change";
}

export interface WaterSelectControl {
  scope: WaterScope;
  group: WaterGroup;
  key: string;
  label: string;
  kind: "select";
  options: readonly { value: number; label: string }[];
  visibleWhen?: WaterVisibleWhen;
}

export interface WaterColorControl {
  scope: WaterScope;
  group: WaterGroup;
  key: string;
  label: string;
  kind: "color";
}

/** 水位：null＝跟随潮位；渲染器在同一行画「跟潮/手动」下拉加数值滑杆。 */
export interface WaterLevelControl {
  scope: WaterScope;
  group: WaterGroup;
  key: string;
  label: string;
  kind: "level";
  min: number;
  max: number;
  step: number;
  precision: number;
  unit?: string;
}

export type WaterControl =
  | WaterRangeControl
  | WaterSelectControl
  | WaterColorControl
  | WaterLevelControl;

export const WATER_GROUPS: readonly { id: WaterGroup; label: string }[] = [
  { id: "water", label: "水上 · 调参" },
  { id: "underwater", label: "水下 · 光学" },
];

const ON_OFF = [
  { value: 1, label: "开" },
  { value: 0, label: "关" },
];

// 值域与 surface.ts setParams 的 clamp 一致；面板不另造界限。
export const WATER_CONTROLS: readonly WaterControl[] = [
  { scope: "water", group: "water", key: "level", label: "水位", kind: "level", min: -5, max: 10, step: 0.1, precision: 2, unit: "m" },
  { scope: "water", group: "water", key: "waveScale", label: "波高倍率", kind: "range", min: 0, max: 3, step: 0.05, precision: 2 },
  { scope: "water", group: "water", key: "fresCap", label: "反射上限", kind: "range", min: 0.3, max: 1, step: 0.01, precision: 2 },
  { scope: "water", group: "water", key: "alphaFloor", label: "透明度下限", kind: "range", min: 0, max: 1, step: 0.01, precision: 2 },
  { scope: "water", group: "water", key: "bodyColor", label: "水体色", kind: "color" },
  { scope: "water", group: "water", key: "normalTile", label: "法线平铺", kind: "range", min: 16, max: 8192, step: 16, precision: 0, unit: "m" },
  { scope: "water", group: "water", key: "fft", label: "FFT 活谱", kind: "select", options: ON_OFF },
  { scope: "water", group: "water", key: "fftDisp", label: "谱顶点位移", kind: "select", options: ON_OFF, visibleWhen: { scope: "water", key: "fft", equals: 1 } },
  { scope: "water", group: "water", key: "env", label: "天空环境反射", kind: "select", options: ON_OFF },
  { scope: "water", group: "water", key: "dikeBed", label: "堤床 SDF", kind: "select", options: ON_OFF },
  { scope: "water", group: "water", key: "bed", label: "床面高程图", kind: "select", options: ON_OFF },
  { scope: "water", group: "water", key: "foam", label: "泡沫强度", kind: "range", min: 0, max: 1, step: 0.01, precision: 2 },
];

export const UNDERWATER_CONTROLS: readonly WaterControl[] = [
  { scope: "underwater", group: "underwater", key: "abs", label: "浑浊倍率", kind: "range", min: 0.2, max: 2.5, step: 0.05, precision: 2 },
  { scope: "underwater", group: "underwater", key: "murk", label: "内散射强度", kind: "range", min: 0, max: 1.5, step: 0.01, precision: 2 },
  { scope: "underwater", group: "underwater", key: "exposure", label: "水下曝光", kind: "range", min: 0.8, max: 3, step: 0.01, precision: 2 },
  { scope: "underwater", group: "underwater", key: "shafts", label: "光柱强度", kind: "range", min: 0, max: 5, step: 0.1, precision: 1 },
  { scope: "underwater", group: "underwater", key: "caustics", label: "焦散强度", kind: "range", min: 0, max: 2, step: 0.05, precision: 2 },
  { scope: "underwater", group: "underwater", key: "snow", label: "悬浮颗粒", kind: "range", min: 0, max: 1.5, step: 0.01, precision: 2 },
  { scope: "underwater", group: "underwater", key: "eta", label: "天窗折射率", kind: "range", min: 1.05, max: 1.6, step: 0.01, precision: 3 },
  { scope: "underwater", group: "underwater", key: "surfaceRipple", label: "浪底波纹", kind: "range", min: 0, max: 2.5, step: 0.05, precision: 2 },
  { scope: "underwater", group: "underwater", key: "skyGain", label: "天窗亮度", kind: "range", min: 0.4, max: 2.4, step: 0.05, precision: 2 },
  { scope: "underwater", group: "underwater", key: "tirContrast", label: "全反射波纹", kind: "range", min: 0, max: 2.2, step: 0.05, precision: 2 },
  { scope: "underwater", group: "underwater", key: "tint", label: "水体色", kind: "color" },
];

export function waterControl(scope: WaterScope, key: string): WaterControl | undefined {
  return [...WATER_CONTROLS, ...UNDERWATER_CONTROLS].find(
    (control) => control.scope === scope && control.key === key,
  );
}

/** 典型海岸场景的水域、波浪与地质联动预设（水上水色/浪高/水位 + 水下浑浊度/底质）。 */
export interface CoastalScenePreset {
  id: "chongming" | "hainan";
  label: string;
  water: {
    level: number;
    waveScale: number;
    bodyColor: [number, number, number];
    fresCap: number;
    alphaFloor: number;
    foam: number;
  };
  underwater: {
    abs: number;
    murk: number;
    exposure: number;
    shafts: number;
    caustics: number;
    snow: number;
    tint: [number, number, number];
  };
  /** 水下底质泥沙混合度：0 = 洁净海边细白砂，1 = 冲积泥沙质淤泥。 */
  sediment: number;
}

/** 崇明岛（黄蓝色水域、泥沙质地质、大浪）与海南岛（天蓝色水域、海边细砂、小浪）专属预设表。 */
export const COASTAL_SCENE_PRESETS: Readonly<Record<CoastalScenePreset["id"], CoastalScenePreset>> = {
  chongming: {
    id: "chongming",
    label: "崇明岛 · 黄蓝泥沙大浪",
    water: {
      level: 1.55,
      waveScale: 2.15,
      bodyColor: [0.30, 0.28, 0.17],
      fresCap: 0.84,
      alphaFloor: 0.44,
      foam: 0.15,
    },
    underwater: {
      abs: 1.45,
      murk: 0.92,
      exposure: 1.35,
      shafts: 0.9,
      caustics: 0.4,
      snow: 0.85,
      tint: [0.22, 0.28, 0.15],
    },
    sediment: 1.0,
  },
  hainan: {
    id: "hainan",
    label: "海南岛 · 天蓝海砂小浪",
    water: {
      level: 0.35,
      waveScale: 0.42,
      bodyColor: [0.032, 0.42, 0.68],
      fresCap: 0.66,
      alphaFloor: 0.38,
      foam: 0.0,
    },
    underwater: {
      abs: 0.58,
      murk: 0.20,
      exposure: 1.58,
      shafts: 2.2,
      caustics: 1.35,
      snow: 0.22,
      tint: [0.03, 0.48, 0.72],
    },
    sediment: 0.0,
  },
};

/** 按视角键查找对应的海岸场景预设；非专属海岸视角返回 undefined。 */
export function coastalScenePreset(viewKey: string): CoastalScenePreset | undefined {
  if (viewKey === "chongming" || viewKey === "hainan") {
    return COASTAL_SCENE_PRESETS[viewKey];
  }
  return undefined;
}