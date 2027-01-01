import * as Cesium from "cesium";
import type { Layer, LayerFactory } from "../core/layer";
import type { HydrologyService } from "../core/hydrology";
import type { SeaBedSource } from "../core/context";
import { createWaterSurface, type WaterTunables } from "./water/surface";
import { createFallbackFloor } from "./water/fallbackFloor";
import { createUnderwaterEcology } from "./water/underwaterEcology";
import { installUnderwaterCameraController } from "./water/underwaterCamera";
import { addUnderwaterFX, type UnderwaterTunables } from "./water/underwater";
import {
  clearUnderwaterDefaults, clearWaterDefaults,
  readUnderwaterDefaults, readWaterDefaults,
  type UnderwaterColorDefaults,
} from "./water/defaultOverride";
import { getUnderwaterFactor, isUnderwater } from "../core/underwaterState";
import { debugNote } from "../core/debug";

/** 水面图层门面：除最小 Layer 契约外，给二级抽屉读写全部可调参数。 */
export interface WaterLayer extends Layer {
  getWaterParams(): WaterTunables;
  setWaterParams(patch: Partial<WaterTunables>): WaterTunables;
  /** 水下光学（浑水/内散射/曝光/光柱/颗粒）——「水」抽屉的水下组走这组口。 */
  getUnderwaterParams(): UnderwaterTunables;
  setUnderwaterParams(patch: Partial<UnderwaterTunables>): void;
  /** 恢复引擎默认并清空水面覆盖档。 */
  resetWaterParams(): WaterTunables;
  /** 恢复引擎默认并清空水下覆盖档。 */
  resetUnderwaterParams(): UnderwaterTunables;
  /** 切换水下海底地质混合度：0 = 海南洁净海边细砂，0.5 = 默认混合砂，1 = 崇明泥沙质淤泥。 */
  setBedSediment(mudMix: number): void;
  /** 相机是否入水：水下组的显隐门（同「天空坞点云才现」的做法）。 */
  isUnderwater(): boolean;
}

export const waterLayer: LayerFactory = {
  id: "water",
  label: "水面",
  domain: "surface",
  defaultVisible: true,
  create: (ctx) => {
    const surface = createWaterSurface(ctx);
    // 启动套用：先快照引擎默认值（「恢复默认」的基准），再叠 localStorage 覆盖档。
    const waterEngineDefaults = surface.getParams();
    const storedWater = readWaterDefaults(waterEngineDefaults);
    if (storedWater) surface.setParams(storedWater);
    // 水文服务：水面是开关与水位的事实源；床面高程图由泥面层经 setBed 挂进来。
    const listeners = new Set<() => void>();
    let bed: SeaBedSource | null = null;
    const notify = () => {
      for (const callback of listeners) callback();
    };
    const hydrology: HydrologyService = {
      isOn: () => surface.isVisible(),
      waterZ: surface.getWaterZ,
      waterColor: () => surface.getParams().bodyColor,
      bed: () => bed,
      setBed(next) {
        bed = next;
        surface.attachBed(next);
        notify();
      },
      subscribe(callback) {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    };
    ctx.hydrology = hydrology;
    // 验收用：让截图脚本能拿到实时潮位水面高程 waterZ（只进 __hs 汇总表，不加全局名）。
    debugNote("hydrology", hydrology);
    // 滩面高程异步加载的窗口期（及纯引擎无滩面场景）垫一块 3D 起伏浅海沙丘底，避免进场一片黑，
    // 同时作为无真滩面时的水下防穿底护栏；并挂载本土水草（藨草）+ 天然礁石 + 上海近海银鳞鱼群。
    const fallbackFloor = createFallbackFloor(ctx.viewer, surface.getWaterZ, ctx.repo.scene().fallbackFloorRef);
    const ecology = createUnderwaterEcology(ctx.viewer, fallbackFloor.getAnchor, ctx.repo.scene().fallbackFloorRef);
    const bedElevAt = (lon: number, lat: number): number | null => {
      const b = ctx.terrain?.bedAt(lon, lat);
      if (b !== null && b !== undefined) return b * ctx.exaggeration;
      return fallbackFloor.floorZ(lon, lat);
    };
    // 水下专属相机交互：入水自动接管（左键原地环视、右键水平漫游、滚轮精准推进、软顶棚防意外冲出海面），出水自动交还 Cesium 原生交互。
    const uwCamera = installUnderwaterCameraController(
      ctx.viewer,
      () => hydrology.isOn(),
      surface.getWaterZ,
      bedElevAt,
    );
    // bedElevAt：水下相机「滩面碰撞」用（Cesium 碰撞不认自绘图元，见 underwater.ts）；
    // 滩面渲染高程＝原始高程×纵向放大，查询乘同一个倍率才对得上；无真滩面时回退到 3D 沙丘高程。
    const underwater = addUnderwaterFX(
      ctx.viewer,
      () => hydrology.isOn(),
      surface.getWaterZ,
      bedElevAt,
      () => ctx.skyEnvironment,
      // 同源波场：水下仰视与网格共用纹理/时钟/焦点（2026-12-05）。
      () => surface.getWaveSource(),
      ctx.repo.scene().site.origin,
      ctx.repo.scene().underwaterBounds,
      surface.getReflectionBed,
      () => ctx.vessel?.shaftOccluder?.() ?? null,
    );
    const pickUnderwater = (t: UnderwaterTunables): UnderwaterColorDefaults => ({
      abs: t.abs,
      murk: t.murk,
      exposure: t.exposure,
      shafts: t.shafts,
      caustics: t.caustics,
      snow: t.snow,
      tint: [...t.tint],
      eta: t.eta,
      surfaceRipple: t.surfaceRipple,
      skyGain: t.skyGain,
      tirContrast: t.tirContrast,
    });
    const underwaterEngineDefaults = pickUnderwater(underwater.getParams());
    const storedUnderwater = readUnderwaterDefaults(underwaterEngineDefaults);
    if (storedUnderwater) underwater.setParams(storedUnderwater);
    // 相机入水热更：网格水面整层让位给水下程序化天窗（shaders.ts u_underwater），
    // 否则网格底面把远端泡沫亮边/雾后色盖上来＝水下仰视那条白亮横带。
    const offUnderwaterFlag = ctx.viewer.scene.preUpdate.addEventListener(() => {
      surface.setUnderwaterFlag(getUnderwaterFactor());
    });
    // 时间源由 fillSurface 晚于水面创建：等 time-ready 后订阅，不再靠注册表全层广播。
    let timeUnsub: (() => void) | null = null;
    const syncTime = () => {
      const time = ctx.time;
      if (!time) return;
      const state = time.getTimeline();
      surface.setProjectTime(state.progress, state.projectMs);
      surface.setTideMode(state.tideMode);
    };
    const offTimeReady = ctx.events.on("time-ready", () => {
      if (timeUnsub) return;
      const time = ctx.time;
      if (!time) return;
      timeUnsub = time.subscribe(syncTime);
    });
    syncTime();
    const layer: WaterLayer = {
      setVisible: (v) => {
        if (surface.isVisible() === v) return;
        surface.setVisible(v);
        // 开关联动水底着色、远景云与砂面湿度：订阅方各自读 hydrology.isOn()。
        notify();
      },
      setExaggeration: (scale) => surface.setExaggeration(scale),
      getWaterParams: () => surface.getParams(),
      setWaterParams: (patch) => surface.setParams(patch),
      getUnderwaterParams: underwater.getParams,
      setUnderwaterParams: underwater.setParams,
      resetWaterParams() {
        surface.setParams(waterEngineDefaults);
        clearWaterDefaults();
        return surface.getParams();
      },
      resetUnderwaterParams() {
        underwater.setParams(underwaterEngineDefaults);
        fallbackFloor.setSediment(0.5);
        ecology.setSediment(0.5);
        clearUnderwaterDefaults();
        return underwater.getParams();
      },
      setBedSediment: (mudMix) => {
        fallbackFloor.setSediment(mudMix);
        ecology.setSediment(mudMix);
      },
      isUnderwater: () => isUnderwater(),
      /** 拆卸后停止依赖水面开关的环境更新，其他图层同步恢复非水下着色。 */
      dispose() {
        offTimeReady();
        timeUnsub?.();
        offUnderwaterFlag();
        uwCamera.dispose();
        underwater.dispose();
        ecology.dispose();
        fallbackFloor.dispose();
        surface.dispose();
        ctx.hydrology = null;
        listeners.clear();
        bed = null;
      },
    };
    return layer;
  },
};
