/**
 * 施工时间服务：工程时间轴（进度/播放/潮汐模式）的唯一入口。
 *
 * 由 fillSurface 提供（底层是 SandController），main 用 ctx.time 驱动 UI 与 tick；
 * 水面、绞吸船等消费方通过 ctx.time.subscribe 订阅，不再依赖
 * LayerRegistry.broadcastProjectTime / broadcastTideMode 的全层广播。
 */
import type { LayerPanel, LayerReadout, ProjectTimelineState, TimelineStatus } from "./layer";

export interface TimeService {
  seekRatio(progress: number): Promise<void>;
  play(): void;
  pause(): void;
  tick(deltaSeconds: number): void;
  getTimeline(): ProjectTimelineState;
  getStatus?(): TimelineStatus;
  /** 已计算到的进度（0..1），目标进度可能在长跳转中领先。 */
  getComputedProgress?(): number;
  subscribe(callback: () => void): () => void;
  getReadouts(): LayerReadout[];
  getPanel?(): LayerPanel;
}
