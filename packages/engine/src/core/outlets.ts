import type { SandOutletFxOptions, SandOutletsFxSource } from "./context";

/**
 * 砂口服务：出砂数据、显示开关、来管折线与「吹口」标记开关的唯一入口。
 *
 * 多方写入、多方只读：砂面层写实时数据与开关，管线层写折线，UI 改「吹口」开关；
 * 砂口模型/粒子/标号只读。与 terrain / hydrology / time 同一套口径。
 */
export interface OutletsService {
  /** 砂口实时数据（砂面每步重建后写入）；未就绪时 null。 */
  fx(): SandOutletsFxSource | null;
  /** 出砂效果显示开关（砂面板「显示」组）。 */
  options(): SandOutletFxOptions;
  /** 主管线折线（经纬度），砂口模型据此取「来管方向」。 */
  routes(): ReadonlyArray<ReadonlyArray<[number, number]>> | null;
  /** 「吹口」开关：只隐藏点位/标号/轨迹，管线本体不受影响。 */
  marksOn(): boolean;
  /**
   * 写入实时数据。**不触发订阅**：砂面每 0.5 秒写一次，读取方逐帧轮询；
   * 若这里通知，会让管线重建跟着砂面每步重跑。
   */
  setFx(source: SandOutletsFxSource | null): void;
  setOptions(patch: Partial<SandOutletFxOptions>): void;
  setRoutes(routes: ReadonlyArray<ReadonlyArray<[number, number]>> | null): void;
  setMarksOn(on: boolean): void;
  /** 订阅开关/折线变化（不含 setFx），返回退订。 */
  subscribe(callback: () => void): () => void;
}

/** 装配层创建唯一实例；服务本身不持有渲染资源。 */
export function createOutlets(): OutletsService {
  let fx: SandOutletsFxSource | null = null;
  let options: SandOutletFxOptions = { model: true, particles: true };
  let routes: ReadonlyArray<ReadonlyArray<[number, number]>> | null = null;
  let marks = true;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const callback of listeners) callback();
  };
  return {
    fx: () => fx,
    options: () => options,
    routes: () => routes,
    marksOn: () => marks,
    setFx(next) {
      fx = next;
    },
    setOptions(patch) {
      options = { ...options, ...patch };
      notify();
    },
    setRoutes(next) {
      if (routes === next) return;
      routes = next;
      notify();
    },
    setMarksOn(on) {
      if (marks === on) return;
      marks = on;
      notify();
    },
    subscribe(callback) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  };
}
