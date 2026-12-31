/**
 * 云族元数据与散射常量（cloud-lab 技法移植的纯数据部分）。
 *
 * 来源：github.com/lovisdotio/cloud-lab（作者 Lovis Odin）。
 * 获许可使用（口头，2026-12-13）；书面确认前不对外再分发。
 *
 * 放 config 层的原因：面板控件（config/skyControls）与云层着色器（layers/sky）
 * 共用这份元数据，而依赖门禁禁止 config → layers 边。GLSL 部分留在
 * layers/sky/families.ts（那边 re-export 本文件）。
 */

/** 族元数据：value=面板取值（0=auto），kind=cloud-lab 原 kind 编号 */
export interface CloudFamilyMeta {
  value: number;
  kind: number;
  label: string;
}

export const CLOUD_FAMILIES: readonly CloudFamilyMeta[] = [
  { value: 0, kind: -1, label: "自动 · 混合" },
  { value: 1, kind: 0, label: "积云" },
  { value: 2, kind: 1, label: "积雨云" },
  { value: 3, kind: 2, label: "卷云" },
  { value: 4, kind: 3, label: "荚状云" },
  { value: 5, kind: 4, label: "乳状云" },
  { value: 6, kind: 5, label: "层积云" },
  { value: 7, kind: 6, label: "超级单体" },
  { value: 8, kind: 7, label: "云海" },
];

/** 面板取值 → cloud-lab kind；0（auto）返回 -1 表示走原路径 */
export function familyKind(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return -1;
  return Math.min(Math.round(value), CLOUD_FAMILIES.length - 1) - 1;
}

/** 各族原始竖向跨度（km，cloud-lab library.mjs span.y 顺序 0..7） */
export const FAMILY_SPAN_Y_KM: readonly number[] = [7.5, 14, 9, 8, 9, 6, 12, 7];

/** 四瓣 HG 相函数（trace.glsl forwardPhase 权重链）：基值＋两前瓣＋一后瓣 */
export const PHASE_BASE = 0.22;
export const PHASE_LOBES: readonly { g: number; weight: number; front: boolean }[] = [
  { g: 0.64, weight: 0.335, front: true },
  { g: 0.89, weight: 0.043, front: true },
  { g: -0.28, weight: 0.13, front: false },
];

/** 指数间距光可见性步进（bake.glsl Sunlight）：步长 s0×ratio^i，光学厚度早停 */
export const LIGHT_MARCH = {
  step0: 120,
  ratio: 1.304,
  maxSteps: 16,
  /** 光学厚度早停阈值：exp(-30)≈1e-13，等价原文 tau·extinction>85 的不透明语义 */
  earlyOd: 30,
} as const;

/** 光 march 步长序列（与 GLSL 循环同式，供单测核对收敛与早停预算） */
export function lightMarchSteps(count: number): number[] {
  const n = Math.max(0, Math.min(count, LIGHT_MARCH.maxSteps));
  const out: number[] = [];
  let s = LIGHT_MARCH.step0;
  for (let i = 0; i < n; i++) {
    out.push(s);
    s *= LIGHT_MARCH.ratio;
  }
  return out;
}