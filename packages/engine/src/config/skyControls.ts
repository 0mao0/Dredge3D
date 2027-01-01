import { CLOUD_FAMILIES } from "./skyFamilies";

export type SkyScope = "clouds" | "atmosphere";
export type SkyGroup = "basic" | "shape" | "region" | "render" | "atmosphere" | "atmoRender";

/** 显示依赖：主开关等于 equals 时才显示该行（如云影滑杆跟云影图开关联动） */
export interface SkyVisibleWhen {
  scope: SkyScope;
  key: string;
  equals: number;
}

export interface SkyRangeControl {
  scope: SkyScope;
  group: SkyGroup;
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
  visibleWhen?: SkyVisibleWhen;
}

export interface SkySelectControl {
  scope: SkyScope;
  group: SkyGroup;
  key: string;
  label: string;
  kind: "select";
  options: readonly { value: number; label: string }[];
  visibleWhen?: SkyVisibleWhen;
}

export type SkyControl = SkyRangeControl | SkySelectControl;

export const SKY_GROUPS: readonly { id: SkyGroup; label: string; open?: boolean }[] = [
  { id: "basic", label: "云层 · 基本", open: true },
  { id: "shape", label: "云层 · 形态与云核" },
  { id: "region", label: "云层 · 区域与显示" },
  { id: "render", label: "云层 · 渲染与调试" },
  { id: "atmosphere", label: "大气 · 散射与雾霭" },
  { id: "atmoRender", label: "大气 · 渲染" },
];

const range = (
  scope: SkyScope,
  group: SkyGroup,
  key: string,
  label: string,
  min: number,
  max: number,
  step: number,
  precision = 2,
  unit?: string,
  displayScale?: number,
  commit: "input" | "change" = "input",
  visibleWhen?: SkyVisibleWhen,
): SkyRangeControl => ({ scope, group, key, label, kind: "range", min, max, step, precision, unit, displayScale, commit, visibleWhen });

export const SKY_CONTROLS: readonly SkyControl[] = [
  range("clouds", "basic", "coverage", "云量", 0, 1, 0.01, 0, "%", 100),
  range("clouds", "basic", "extinction", "消光 / 厚度", 0.002, 0.04, 0.0005, 4, "m⁻¹"),
  range("clouds", "basic", "exposure", "云曝光", 0.3, 1.8, 0.01),
  range("clouds", "basic", "detailStrength", "边缘细节", 0, 2, 0.01),
  range("clouds", "basic", "cirrus", "高空卷云", 0, 1, 0.01, 0, "%", 100),
  {
    // pass 级总开关：关＝阴影图 stage 摘出链，帧时全额返还（下面两个滑杆随之失效）
    scope: "clouds", group: "basic", key: "shadowMap", label: "云影图", kind: "select",
    options: [{ value: 1, label: "开" }, { value: 0, label: "关" }],
  },
  range("clouds", "basic", "shadowSelf", "云际阴影", 0, 1, 0.01, 0, "%", 100, "input", { scope: "clouds", key: "shadowMap", equals: 1 }),
  range("clouds", "basic", "groundShadow", "地面云影", 0, 1, 0.01, 0, "%", 100, "input", { scope: "clouds", key: "shadowMap", equals: 1 }),
  range("clouds", "basic", "tyndallStrength", "丁达尔光柱", 0, 2, 0.05, 2),
  range("clouds", "basic", "windBearing", "风向", 0, 360, 1, 0, "°"),
  range("clouds", "basic", "windSpeed", "云速", 0, 150, 1, 0, "m/s"),

  range("clouds", "shape", "cellSize", "云胞尺度", 3000, 20000, 100, 0, "m"),
  range("clouds", "shape", "baseHeight", "云底高度", 1500, 6000, 50, 0, "m"),
  range("clouds", "shape", "cloudThickness", "云层厚度", 1200, 6500, 50, 0, "m"),
  range("clouds", "shape", "noiseScale", "云团水平尺度", 10000, 80000, 500, 0, "m"),
  range("clouds", "shape", "verticalNoiseScale", "云团竖向尺度", 700, 5000, 50, 0, "m"),
  range("clouds", "shape", "detailScale", "细节尺度", 300, 4000, 25, 0, "m"),
  range("clouds", "shape", "warpStrength", "域扭曲", 0, 3, 0.01),
  range("clouds", "shape", "densityThreshold", "密度阈值", 0.55, 0.9, 0.001, 3),
  range("clouds", "shape", "densitySoftness", "密度过渡", 0.03, 0.35, 0.005, 3),
  range("clouds", "shape", "coreThreshold", "云核门限", 0.5, 0.9, 0.005, 3),
  range("clouds", "shape", "coreStrength", "云核强度", 0, 1.5, 0.01),
  range("clouds", "shape", "clusterStrength", "高云量聚散", 0, 0.6, 0.01),
  {
    // 云族雕刻（cloud-lab 技法移植）：0=auto 走原密度场零回归，1..8 逐族形变
    scope: "clouds", group: "shape", key: "family", label: "云族", kind: "select",
    options: CLOUD_FAMILIES.map((family) => ({ value: family.value, label: family.label })),
  },
  range("clouds", "shape", "sculpt", "雕刻强度", 0, 2, 0.05, 2),

  range("clouds", "region", "regionRadius", "区域半径", 20000, 150000, 1000, 0, "km", 0.001),
  range("clouds", "region", "clearSite", "站点留白", 0, 1, 0.01, 0, "%", 100),
  range("clouds", "region", "clearRadius", "留白半径", 0, 60000, 500, 0, "km", 0.001),
  range("clouds", "region", "fadeStart", "远距淡出起点", 50000, 1000000, 10000, 0, "km", 0.001),
  range("clouds", "region", "fadeEnd", "远距淡出终点", 200000, 2500000, 10000, 0, "km", 0.001),
  range("clouds", "region", "globalAlpha", "整体透明度", 0, 1, 0.01, 0, "%", 100),

  range("clouds", "render", "steps", "主射线步进", 24, 96, 1, 0),
  range("clouds", "render", "textureScale", "云缓冲比例", 0.25, 1, 0.01, 2, undefined, undefined, "change"),
  {
    scope: "clouds", group: "render", key: "dbg", label: "调试视图", kind: "select",
    options: [
      { value: 0, label: "正常" }, { value: 1, label: "云壳命中" }, { value: 2, label: "覆盖度" },
      { value: 3, label: "密度" }, { value: 4, label: "ENU 坐标" }, { value: 5, label: "天气纹理" },
      { value: 6, label: "覆盖度分解" },
    ],
  },

  range("atmosphere", "atmosphere", "exposure", "大气曝光", 0.5, 2, 0.01),
  range("atmosphere", "atmosphere", "hazeStrength", "远景雾霭", 0, 1, 0.01, 0, "%", 100),
  range("atmosphere", "atmosphere", "sunIntensity", "太阳强度", 4, 40, 0.5, 1),
  range("atmosphere", "atmosphere", "rayleighMul", "Rayleigh 倍率", 0.3, 2, 0.01),
  range("atmosphere", "atmosphere", "rayleighBlue", "Rayleigh 蓝平衡", 15e-6, 36e-6, 0.1e-6, 1, "×10⁻⁶", 1e6),
  range("atmosphere", "atmosphere", "mieMul", "Mie 倍率", 0.2, 6, 0.01),
  range("atmosphere", "atmosphere", "mieG", "Mie 方向性", 0, 0.95, 0.01),
  range("atmosphere", "atmosphere", "multiScatter", "多重散射", 0, 2, 0.05, 2),
  range("atmosphere", "atmosphere", "heightFogDensity", "山岚高度雾", 0, 1, 0.01, 0, "%", 100),
  range("atmosphere", "atmosphere", "heightFogFalloff", "高度雾标高", 30, 600, 10, 0, "m"),
  range("atmosphere", "atmosphere", "terrainRelight", "地形日光立体", 0, 1, 0.01, 0, "%", 100),
  range("atmosphere", "atmosphere", "terrainDetail", "地形微细节", 0, 1, 0.01, 0, "%", 100),

  // 与云的「渲染与调试」对称：手动改过即锁定，画质档不再覆盖（lightSteps 恒 3，不暴露）
  range("atmosphere", "atmoRender", "primarySteps", "天空步进", 4, 24, 1, 0),
  range("atmosphere", "atmoRender", "textureScale", "缓冲比例", 0.25, 1, 0.01, 2, undefined, undefined, "change"),
];

export function skyControl(scope: SkyScope, key: string): SkyControl | undefined {
  return SKY_CONTROLS.find((control) => control.scope === scope && control.key === key);
}
