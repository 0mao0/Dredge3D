/**
 * 计算相机入水过渡因子（0 = 水上，1 = 完全入水）。
 * 过渡带 [+0.35m, -0.90m]（2026-12-05 加宽）：原 [+0.12, -0.38] 太窄，
 * 穿出水面一瞬网格 alpha 硬切、下半屏灰板感明显；加宽后网格让位与水下
 * 体散射在 ~1.25m 行程内交叉淡入淡出。逐像素弯液面过渡仍由水下后处理着色器叠加。
 *
 * @param height 当前相机大地高程（米）
 * @param waterZ 当前实时水面高程（米）
 */
export function underwaterFactor(height: number, waterZ: number | null | undefined): number {
  if (waterZ === null || waterZ === undefined) return 0;
  const top = waterZ + 0.35;
  const bottom = waterZ - 0.90;
  const t = Math.min(Math.max((top - height) / (top - bottom), 0), 1);
  return t * t * (3 - 2 * t);
}

/**
 * 判断相机是否处于需要启用水下后处理的高度范围（含水面波浪弯液面过渡带）。
 * 与 underwaterFactor 的 top 对齐（+0.90m ≈ 波峰可及高度），
 * 不再各用一套数字（原 +0.65 与因子带 [+0.12,-0.38] 互不咬合）。
 *
 * @param height 当前相机大地高程（米）
 * @param waterZ 当前实时水面高程（米）
 */
export function isUnderwaterStageActive(height: number, waterZ: number | null | undefined): boolean {
  if (waterZ === null || waterZ === undefined) return false;
  return height < waterZ + 0.90;
}
