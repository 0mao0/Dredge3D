/**
 * 堤体断面常数唯一事实源（2026-11-03 单源化）。
 * 三处消费方必须从这里取，禁止再各自定义一份：
 * - layers/dikeMesh.ts：堤体几何（PolylineVolume 截面 + 基座线）
 * - core/dikeBed.ts：水面片元的堤体 SDF（并入床面/贴滩泡沫）
 * - 未来 modules/sand 的越堤路由（纯模型可直接 import 本文件，无 Cesium 依赖）
 *
 * 断面：堤顶平台半宽 7m，坡脚半宽 24m，坡底高程 -12m（真米，未乘垂直夸张）。
 */
export const DIKE_BASE_H = -12;
export const DIKE_CREST_HALF = 7;
export const DIKE_BASE_HALF = 24;
