/**
 * 只读内容仓储契约（引擎版）。
 *
 * 图层不直接 fetch 文件，而是通过 EngineRepository 查询；SQLite 实现与内存/JSON 回退
 * 对图层无感。业务插件可声明自己的命名空间扩展（见 engine/types.ts 的 content 字段）。
 */
import type { SceneContent } from "./scene";

/** 统一用 WGS84 经纬度对。 */
export type LonLat = [number, number];

export interface ProjectManifest {
  projectId: string;
  schemaVersion: number;
  contentVersion: string;
  documentTitle: string;
  bannerTitle: string;
}

export interface TideConstituentSpec {
  /** 速度 °/h。 */
  w: number;
  /** 振幅 cm。 */
  a: number;
  /** 相位 °。 */
  p: number;
}

export interface TideTableSpec {
  projectId: string;
  epochMs: number;
  datumOffsetM: number;
  cycleHours: number;
  z0Cm: number;
  constituents: TideConstituentSpec[];
  residualsCm: number[];
}

/** 引擎解释的堤线角色；业务分组仍用 group。 */
export type DikeRole = "overflow" | "axis" | "display";

export interface DikeSpec {
  id: string;
  label: string;
  crest: number;
  baseHalfWidth?: number;
  /** 内容包自定义的工程分组名；引擎不解释其含义。 */
  group: string;
  /** 越堤计算 / 移管基准 / 仅展示。 */
  role: DikeRole;
  points: [number, number][];
}

/** 引擎底层（天空/水面/地形）需要的最小只读内容契约。后续里程碑按需扩展。 */
export interface EngineRepository {
  /** 当前内容包身份；SQLite 与内存回退必须与 project.json 一致。 */
  readonly project: ProjectManifest;
  /** 数据来源标记：sqlite / json（内存回退）。 */
  readonly kind: "json" | "sqlite";
  /** 场景内容：站点、演示时间、视角预设等。 */
  scene(): SceneContent;
  /** 全部堤线：渲染、地形烘焙共用同一份。 */
  dikes(): readonly DikeSpec[];
  tideTable(): TideTableSpec;
}
