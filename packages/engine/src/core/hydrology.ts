import type { SeaBedSource } from "./context";

/**
 * 水文服务：水面开关、水面高程与床面高程源的唯一入口。
 *
 * 水面图层实现并注入 `ctx.hydrology`（开关与水位的事实源）；
 * 泥面图层通过 `setBed` 挂床体高程图；其余图层只读，不再各自摸 ctx 槽位。
 * 与 terrain / time 两个服务同一套口径：提供者注入，消费方只读，订阅代替事件。
 */
export interface HydrologyService {
  /** 水面是否开启（「水」按钮的当前状态）。 */
  isOn(): boolean;
  /** 当前水面高程（场景米）：手动水位优先，否则实时/施工潮位。 */
  waterZ(): number;
  /** 当前水面体色 RGB（0..1），供海工模型计算实时海面环境反弹光。 */
  waterColor?(): readonly [number, number, number];
  /** 床面高程源；泥面图层隐藏时为 null（水面退回无床面着色）。 */
  bed(): SeaBedSource | null;
  /** 泥面图层挂载/卸载床面高程图（仅泥面调用）。 */
  setBed(bed: SeaBedSource | null): void;
  /** 订阅水面开关或床面变化，返回退订函数。 */
  subscribe(callback: () => void): () => void;
}
