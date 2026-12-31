/** 保证镜头阶段位于最近创建的背景之后；Cesium 的 remove 会销毁旧阶段，不能移除再复用。 */
export function followBackground<T>(background: () => unknown, append: () => T, remove: (stage: T) => void) {
  let previous = background();
  let current = append();
  return {
    /** 返回当前有效实例，供诊断和逐帧 uniform 更新。 */
    get current() { return current; },
    /** 只在出现新背景实例时重挂镜头阶段。 */
    sync() {
      const next = background();
      if (next && next !== previous) {
        remove(current);
        current = append();
      }
      previous = next;
    },
    /** 由场景卸载流程释放最后一份实例。 */
    dispose() { remove(current); },
  };
}
