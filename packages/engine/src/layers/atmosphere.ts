import type { Layer, LayerFactory } from "../core/layer";
import type { SkyQuality } from "./sky/skySystem";
import { getSkySystem, releaseSkySystem } from "./sky/skyInstance";

export interface AtmosphereLayer extends Layer {
  setQuality(quality: SkyQuality): void;
  setCloudSpeed(mps: number): void;
  setCloudCoverage(coverage: number): void;
  setSkyValue(scope: "clouds" | "atmosphere", key: string, value: number): void;
  getSkyValue(scope: "clouds" | "atmosphere", key: string): number;
  overwriteSkyParameters(): boolean;
  resetSkyParameters(): boolean;
}

/** 大气层：Rayleigh/Mie 散射天空与太阳，由后处理链的全局开关控制。 */
export const atmosphereLayer: LayerFactory = {
  id: "atmosphere",
  label: "大气",
  domain: "sky",
  defaultVisible: true,
  create(ctx) {
    const sky = getSkySystem(ctx);
    ctx.skyEnvironment = sky.environment;
    sky.showAtmosphere(true); // 太阳由散射着色器接管
    return {
      setVisible: (v) => sky.showAtmosphere(v),
      setEnvTime: (hour) => sky.setTimeOfDay(hour),
      setQuality: (q) => sky.setQuality(q),
      setCloudSpeed: (mps) => sky.setCloudSpeed(mps),
      setCloudCoverage: (coverage) => sky.setCloudCoverage(coverage),
      setSkyValue: (scope, key, value) => sky.setSkyValue(scope, key, value),
      getSkyValue: (scope, key) => sky.getSkyValue(scope, key),
      overwriteSkyParameters: () => sky.overwriteSkyParameters(),
      resetSkyParameters: () => sky.resetSkyParameters(),
      /** 引用计数释放：云门面还在场时只减计数，两层都卸载才销毁后处理链。 */
      dispose() {
        ctx.skyEnvironment = undefined;
        releaseSkySystem();
      },
    } satisfies AtmosphereLayer;
  },
};
