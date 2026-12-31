import { underwaterFactor } from "./underwaterBlend";

/**
 * 水下状态单一事实源：水面层每帧写入，泥面/天空/云/水面网格只读。
 * 避免每层各自读相机高程 + 水位再算一遍，保证所有消费方吃同一个数。
 */
export const underwaterState = {
  /** 0=水上 1=全入水，水面过渡带内平滑插值 */
  factor: 0,
  /** 相机是否在水下（高程 < 水面 − 0.15m） */
  on: false,
};

/**
 * 每帧根据相机高程与实时水位更新全局水下状态。
 *
 * @param height 当前相机大地高程（米）
 * @param waterZ 当前实时水面高程（米）
 */
export function updateUnderwaterState(height: number, waterZ: number | null | undefined): void {
  const z = waterZ ?? null;
  underwaterState.factor = underwaterFactor(height, z);
  underwaterState.on = z !== null && height < z - 0.15;
}

export function getUnderwaterFactor(): number {
  return underwaterState.factor;
}

export function isUnderwater(): boolean {
  return underwaterState.on;
}
