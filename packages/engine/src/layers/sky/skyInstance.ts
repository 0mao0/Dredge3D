import type { LayerContext } from "../../core/context";
import { debugHook, debugRelease } from "../../core/debug";
import { addSkySystem, type SkySystem } from "./skySystem";
import { getUnderwaterFactor } from "../../core/underwaterState";

let instance: SkySystem | null = null;
/** 引用计数：大气与云各持一份，都 dispose 后才真销毁，避免另一层拿到已销毁实例。 */
let refs = 0;

/**
 * 大气与云共用同一套后处理链（散射阶段 + 云阶段 + 合成阶段），
 * 两个图层门面通过这里拿同一个实例，避免重复建阶段。
 * isSeaOn 走 ctx.hydrology 服务：环境图更新只在水面开启时进行（图层间禁直连）。
 */
export function getSkySystem(ctx: LayerContext): SkySystem {
  if (!instance) {
    instance = addSkySystem(
      ctx.viewer,
      () => ctx.hydrology?.isOn() ?? true,
      // 相机入水量：大气/云后处理让位给水面底面的斯涅尔窗（水位走水文服务）。
      // 水面 ±0.5m 带内 0→1 平滑，避免水线闪屏。
      () => getUnderwaterFactor(),
      ctx.repo.scene(),
    );
    debugHook("__sky", instance);
  }
  refs++;
  return instance;
}

/** 门面 dispose 时调用：引用归零才销毁并清引用，保证重建路径拿得到新实例。 */
export function releaseSkySystem(): void {
  refs = Math.max(0, refs - 1);
  if (refs > 0 || !instance) return;
  instance.dispose();
  debugRelease("__sky");
  instance = null;
}
