import type * as Cesium from "cesium";
import type { EngineRepository } from "./repo";
import type { TerrainService } from "./terrain";
import type { TimeService } from "./time";
import type { HydrologyService } from "./hydrology";
import type { OutletsService } from "./outlets";

/**
 * 跨图层共享的地形采样槽。
 * 高程一律用原始米数（未乘夸张），乘倍率由消费方自己负责。
 */
export interface GroundSampler {
  /** 原始地面高程（米）。泥面图层填 seafloor，砂面图层填 fillSurface。 */
  bottomAt(lon: number, lat: number): number;
  /** 该点是否落在（或紧邻）目标面。 */
  covers?(lon: number, lat: number): boolean;
  /** 场景坐标高度（米，已乘垂直夸张）。不在覆盖范围返回 null。 */
  sceneZ?(lon: number, lat: number): number | null;
}

/** 砂口/出砂判定所需的实时运行态（砂面模块产出，管线图层消费，避免互相 import）。 */
export interface SandOutletState {
  id: string;
  lon: number;
  lat: number;
  /** 运行态；只有「运行/接近阈值」才出砂。 */
  state: string;
  /** 有效混合流量（m³/h）。 */
  flowM3h: number;
  /** 折算砂量（m³/h）：驱动粒子发射率。 */
  solidM3h: number;
  /** 移管后的口位是否换过（换了就重建模型与朝向）。 */
  relocationKey: string;
}

/** 参数面板切「出砂效果」开关时写入的槽位；管线图层据此决定是否画砂口模型与粒子。 */
export interface SandOutletFxOptions {
  model: boolean;
  particles: boolean;
}

/**
 * 出砂效果的每帧数据源（砂面图层刷新，管线图层逐帧读）：
 * `outlets` 是全部可见口的坐标/状态，`surfaceZ` 给出该点砂面场景高度。
 * 模型需要的「口子在不在喷砂」「口位换没换」也在这里，管线层据此起停粒子。
 */
export interface SandOutletsFxSource {
  outlets: ReadonlyArray<SandOutletState>;
  /** 该点砂面场景高度（含垂直夸张）；不在砂面上返回 null（口子在岸上，用床面）。 */
  surfaceZ(lon: number, lat: number): number | null;
  /** 口子所在的原始高程（米，吴淞）：岸上口子用床面，粒子落点与管口模型共用。 */
  groundZ(lon: number, lat: number): number;
  /** 该点流速（东/北，m/s），只用于羽流扇形偏转。 */
  currentAt(lon: number, lat: number): { east: number; north: number };
}

/** 每帧采集到的单个出砂口：锚点高度、朝向、运行态与砂量。 */
export interface SandOutletFrame {
  id: string;
  lon: number;
  lat: number;
  /** 口子所在砂面/床面的场景高度（米，含垂直夸张）。 */
  height: number;
  axis: { east: number; north: number };
  state: string;
  solidM3h: number;
  current: { east: number; north: number };
}

/**
 * 管线图层导出的出砂效果验收钩子（与 __outlets 同款 debugHook）。
 * 场景里逐帧运行，验收脚本据此断言「口子有模型、有朝向、在喷砂」。
 */
export interface SandOutletsFxHandle {
  /** 最近一帧采集到的口子（位置/朝向/状态）。 */
  frame(): ReadonlyArray<SandOutletFrame>;
  /** 各口当前在途粒子数与管口模型数量。 */
  stats(): { models: number; particles: Record<string, number> };
  /** 开关（面板外的验收用）：模型与粒子。 */
  setOptions(options: Partial<SandOutletFxOptions>): void;
}


/** 砂面覆盖率纹理槽：只用于隐藏被砂覆盖的原滩面，不参与物理计算。 */
export interface FillSurfaceMask {
  readonly canvas: HTMLCanvasElement;
  readonly originLon: number;
  readonly originLat: number;
  readonly spanLon: number;
  readonly spanLat: number;
  visible: boolean;
}

/**
 * 泥面高程图（GPU 侧）：泥面图层烘焙完 heightBathyTexture 后经
 * `ctx.hydrology.setBed()` 挂到水文服务；水面层拿它算「近岸浅滩青绿 + 贴滩白沫圈」。
 */
export interface SeaBedSource {
  /** R 通道 ∈ [hLo,hHi] 的真实高程图（canvas，行 0＝北）。 */
  heightCanvas: HTMLCanvasElement;
  bounds: { west: number; south: number; east: number; north: number };
  hLo: number;
  hHi: number;
}

/** 天空层持有并更新环境纹理，水面只消费，不接管纹理销毁。 */
export interface SkyEnvironmentSource {
  readonly texture: unknown | null;
  readonly ready: boolean;
  readonly up: Cesium.Cartesian3;
  /** 当前物理太阳光色（归一化线性色相），供水面等模块共享。 */
  readonly sunColor?: Cesium.Cartesian3;
}

/** 图层间唯一的通信通道：只允许具名事件，禁止互相 import。 */
export type LayerEventName =
  | "surface-changed"
  | "basemap-changed"
  | "pipelines-changed"
  | "time-ready";

export interface EventBus {
  on(name: LayerEventName, callback: () => void): () => void;
  emit(name: LayerEventName): void;
}

/** 通用浮体—水面交互描述：任意船只、海工平台或浮标均可按自身尺度与代表色注入水面渲染层。 */
export interface MarineFloatProfile {
  /** 归一化浮体局部 (x, y) 转米制比例及沿船长中心偏移 [scaleX, scaleY, alongOffsetM]。 */
  readonly axisMeters: readonly [number, number, number];
  /** 吃水轮廓圆角盒 [halfAcrossM, halfAlongM, cornerRadiusM]。 */
  readonly footprint: readonly [number, number, number];
  /** 下层吃水壳、中层干舷、上层建筑的代表色（0..1）。 */
  readonly colors: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ];
}

/** 装配层注入给每个图层的运行环境。 */
export interface LayerContext {
  /** 只读内容仓储：图层不直接 import 数据文件，SQLite 与内存回退对图层无感。 */
  readonly repo: EngineRepository;
  /** 地形服务：高程读数的唯一入口（core/terrain.ts，由装配层注入）。 */
  terrain: TerrainService;
  /** 地表版本号：砂面重建/显隐变化时由砂层 +1，消费方据此跳过重复重贴。 */
  surfaceVersion: number;
  viewer: Cesium.Viewer;
  /** 垂直夸张的唯一事实源；广播由注册表执行并更新这里。 */
  exaggeration: number;
  /** 水文服务（水面图层创建时注入）：水面开关、水位、床面高程从 `ctx.hydrology` 读。 */
  hydrology: HydrologyService | null;
  /** 吹填管线图层开关的事实源：管线层写入并广播 "pipelines-changed"，砂口标记读这里跟随显隐。 */
  pipelinesOn: boolean;
  /** 海底采样槽，泥面图层创建时填充。 */
  seafloor: GroundSampler | null;
  /** 绞吸船实时位置槽，船层创建时填充；水下视角据此跟船（静态机位会脱靶）。 */
  vessel: {
    position(): Cesium.Cartesian3 | null;
    /** 将跟船机位的局部坐标转换为当前世界坐标。 */
    localPoint?(point: Cesium.Cartesian3): Cesium.Cartesian3;
    /** 可见船壳的世界坐标到单位椭球变换；没有遮挡代理时返回空。 */
    shaftOccluder?(): Cesium.Matrix4 | null;
    /** 通用浮体—水面交互描述（尺度与代表色）；未提供时水面退回中性默认。 */
    surfaceProfile?(): MarineFloatProfile | null;
  } | null;
  /** 吹填砂面采样槽，砂面图层创建时填充。 */
  fillSurface: GroundSampler | null;
  /** 施工时间服务（fillSurface 创建时注入）：播放状态与进度从这里读，不再全层广播。 */
  time: TimeService | null;
  /** 砂口服务（装配层创建）：出砂数据、显示开关、来管折线、吹口标记开关。 */
  readonly outlets: OutletsService;
  /** 砂面覆盖率纹理，原滩面据此在有砂处淡出。 */
  fillMask: FillSurfaceMask | null;
  /** 可选的天空半球反射图；无天空系统时水面使用解析回退。 */
  skyEnvironment?: SkyEnvironmentSource;
  events: EventBus;
}

export function createEventBus(): EventBus {
  const listeners = new Map<LayerEventName, Array<() => void>>();
  return {
    on(name, callback) {
      const list = listeners.get(name) ?? [];
      list.push(callback);
      listeners.set(name, list);
      return () => {
        const current = listeners.get(name);
        if (!current) return;
        const index = current.indexOf(callback);
        if (index >= 0) current.splice(index, 1);
      };
    },
    emit(name) {
      for (const callback of listeners.get(name) ?? []) callback();
    },
  };
}
