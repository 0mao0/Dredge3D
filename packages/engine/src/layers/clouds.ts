import type { Layer, LayerFactory } from "../core/layer";
import { getSkySystem, releaseSkySystem } from "./sky/skyInstance";

/**
 * 云层：开关只动云合成的 globalAlpha，
 * 与大气散射彼此独立——关云不影响天空，关大气也不带跑云。
 */
export const cloudsLayer: LayerFactory = {
  id: "clouds",
  label: "云朵",
  domain: "sky",
  defaultVisible: true,
  create(ctx) {
    const sky = getSkySystem(ctx);
    return {
      setVisible: (v) => sky.showClouds(v),
      setEnvTime: (hour) => sky.setTimeOfDay(hour),
      /** 引用计数释放：与大气门面共享同一条后处理链，归零才销毁。 */
      dispose: () => releaseSkySystem(),
    } satisfies Layer;
  },
};
