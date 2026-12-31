import type { Layer, LayerDomain } from "./layer";
import type { LayerContext } from "./context";

export interface LayerEntry {
  id: string;
  label: string;
  domain: LayerDomain;
  visible: boolean;
  layer: Layer;
}

/**
 * 图层注册表：谁存在、谁可见、广播给谁，全部看这里。
 * 加图层只需要在 layers/registry.ts 的清单里加一行工厂。
 */
export class LayerRegistry {
  private entries = new Map<string, LayerEntry>();
  private order: string[] = [];

  constructor(private ctx: LayerContext) {}

  add(id: string, label: string, domain: LayerDomain, layer: Layer, visible: boolean): void {
    this.entries.set(id, { id, label, domain, visible, layer });
    this.order.push(id);
    layer.setVisible(visible);
  }

  byId(id: string): Layer | undefined {
    return this.entries.get(id)?.layer;
  }

  /** 按扩展接口取图层，调用方自己保证 id 对应的实现匹配 T。 */
  byIdAs<T extends Layer>(id: string): T | undefined {
    return this.entries.get(id)?.layer as T | undefined;
  }

  entry(id: string): LayerEntry | undefined {
    return this.entries.get(id);
  }

  list(): LayerEntry[] {
    return this.order.map((id) => this.entries.get(id)!);
  }

  isVisible(id: string): boolean {
    return this.entries.get(id)?.visible ?? false;
  }

  setVisible(id: string, visible: boolean): void {
    const entry = this.entries.get(id);
    if (!entry || entry.visible === visible) return;
    entry.visible = visible;
    entry.layer.setVisible(visible);
  }

  /** 垂直夸张：先更新唯一事实源，再广播给每个实现了该方法的图层。 */
  broadcastScale(scale: number): void {
    this.ctx.exaggeration = scale;
    for (const entry of this.entries.values()) {
      entry.layer.setExaggeration?.(scale);
    }
  }

  remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    entry.layer.dispose?.();
    this.entries.delete(id);
    this.order = this.order.filter((value) => value !== id);
    return true;
  }

  broadcastEnvTime(hour: number): void {
    for (const entry of this.entries.values()) {
      entry.layer.setEnvTime?.(hour);
    }
  }
}
