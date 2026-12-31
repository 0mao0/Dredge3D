import type { LayerContext } from "./context";
import type { TimeService } from "./time";

/** 图层所属的空间域：天 -> 水面 -> 结构 -> 水下 -> 资产 -> 服务。 */
export type LayerDomain =
  | "sky"
  | "surface"
  | "structure"
  | "submerged"
  | "asset"
  | "service";

/**
 * 所有图层的最小契约。没有的方法就不实现：
 * 注册表广播时会跳过缺省项。
 */
export interface Layer {
  setVisible(visible: boolean): void;
  /** 运行时算出的初始可见性（如底图按瓦片包在场与否）；缺省走工厂 defaultVisible。 */
  readonly initialVisible?: boolean;
  /** 垂直夸张倍率，由注册表统一广播，图层内部不再各自持有滑杆值。 */
  setExaggeration?(scale: number): void;
  /** 环境时刻（北京时间小时数），只有天空类图层响应。 */
  setEnvTime?(hour: number): void;
  /** 拆卸时释放 Worker、监听器和场景资源。 */
  dispose?(): void;
}

export interface LayerReadout {
  id: string;
  label: string;
  value: string;
}

export interface LayerPanel {
  mount(container: HTMLElement): void;
  dispose(): void;
}

export interface ProjectTimelineState {
  projectMs: number;
  startMs: number;
  endMs: number;
  progress: number;
  playing: boolean;
  playbackSec: number;
  tideMode: "live" | "project";
}

export interface TimelineStatus {
  phase: "idle" | "computing" | "error" | "disposed";
  message: string | null;
}

/** 既是图层、又提供施工时间轴（fillSurface）。时间能力见 core/time.ts。 */
export interface TimelineLayer extends Layer, TimeService {}

/**
 * 图层间服务令牌：显式声明“谁提供、谁消费”。
 * 第 1 步只把创建期硬依赖纳入排序；运行期事件/槽位耦合记在 optionalRequires。
 */
export type ServiceToken = string;

/** 图层工厂：声明式注册进注册表，由装配层按依赖排序实例化。 */
export interface LayerFactory {
  id: string;
  /** 中文名，供日志与将来的图层面板使用。 */
  label: string;
  domain: LayerDomain;
  defaultVisible: boolean;
  /** 创建期硬依赖：提供者必须先创建；缺失或成环时装配直接失败。 */
  requires?: readonly ServiceToken[];
  /** 本层对外提供的服务令牌；同一令牌只能有一个提供者。 */
  provides?: readonly ServiceToken[];
  /** 运行期软依赖：只用于诊断事件/槽位耦合，不参与排序。 */
  optionalRequires?: readonly ServiceToken[];
  create(ctx: LayerContext): Layer | Promise<Layer>;
}
