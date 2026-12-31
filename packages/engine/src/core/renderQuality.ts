/** 高画质档分辨率上限与总像素预算（约 2560×1484，兼顾清晰度与体积云/散射帧率）。 */
const HIGH_SCALE = 1.25;
const HIGH_PIXEL_BUDGET = 3_800_000;
/** 均衡档总像素预算（约 1080p+，防止高 DPI 屏幕在均衡档也落入 4K 渲染）。 */
const MED_PIXEL_BUDGET = 2_600_000;
/** 省电档总像素预算（约 900p）。 */
const LOW_PIXEL_BUDGET = 1_500_000;

/**
 * 按像素预算计算单档分辨率缩放倍率，避免高 DPI 屏（dpr >= 1.5）乘以倍率后爆炸到 4K。
 */
function budgetedScale(width: number, height: number, dpr: number, maxScale: number, minScale: number, budget: number): number {
  const safeW = Math.max(1, width);
  const safeH = Math.max(1, height);
  const safeDpr = Math.max(1, dpr);
  const nativePixels = safeW * safeH * safeDpr * safeDpr;
  const budgetScale = Math.sqrt(budget / nativePixels);
  return Math.min(maxScale, Math.max(minScale, budgetScale));
}

/**
 * 计算高画质档的 Cesium `viewer.resolutionScale`：
 * 1080p@1x 保持 1.25× 清晰超采样，高 DPI 屏则自动收敛到总像素预算内。
 */
export function highResolutionScale(width: number, height: number, dpr: number): number {
  return budgetedScale(width, height, dpr, HIGH_SCALE, 0.75, HIGH_PIXEL_BUDGET);
}

/**
 * 按全局画质档位（low / med / high）与视口尺寸/DPI 计算目标 `viewer.resolutionScale`。
 */
export function resolutionScaleForQuality(
  quality: "low" | "med" | "high",
  width: number,
  height: number,
  dpr: number,
): number {
  if (quality === "high") return highResolutionScale(width, height, dpr);
  if (quality === "low") return budgetedScale(width, height, dpr, 0.75, 0.55, LOW_PIXEL_BUDGET);
  return budgetedScale(width, height, dpr, 1.0, 0.65, MED_PIXEL_BUDGET);
}
