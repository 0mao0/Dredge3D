/**
 * 排序器只需要“id + 依赖/提供服务”这三个字段。
 * 令牌用 string 而不是 ServiceToken 联合，测试可用任意字符串构造最小图；
 * 真实图层的 ServiceToken 联合仍由 LayerFactory 约束。
 */
export interface LayerOrderNode {
  id: string;
  requires?: readonly string[];
  provides?: readonly string[];
}

/**
 * 按 requires/provides 做稳定拓扑排序。
 *
 * 只排硬依赖；optionalRequires 仅用于诊断，不参与排序。
 * 无依赖时保持清单原顺序；有依赖时只把提供者提前，不改变无关层的相对顺序。
 * 这样第 1 步不会改变任何图层的实际创建顺序与渲染行为。
 */
export function resolveLayerOrder<T extends LayerOrderNode>(factories: readonly T[]): T[] {
  const indexById = new Map<string, number>();
  factories.forEach((factory, index) => {
    if (indexById.has(factory.id)) throw new Error(`重复的图层 id: "${factory.id}"`);
    indexById.set(factory.id, index);
  });

  const provider = new Map<string, number>();
  factories.forEach((factory, index) => {
    for (const token of factory.provides ?? []) {
      const existing = provider.get(token);
      if (existing !== undefined) {
        throw new Error(`服务 "${token}" 有两个提供者: "${factories[existing].id}" 与 "${factory.id}"`);
      }
      provider.set(token, index);
    }
  });

  const deps = factories.map((factory, index) => {
    const set = new Set<number>();
    for (const token of factory.requires ?? []) {
      const dependency = provider.get(token);
      if (dependency === undefined) {
        throw new Error(`图层 "${factory.id}" 依赖未声明的服务 "${token}"`);
      }
      if (dependency === index) {
        throw new Error(`图层 "${factory.id}" 依赖自己提供的服务 "${token}"`);
      }
      set.add(dependency);
    }
    return set;
  });

  // 0=未访问，1=访问中，2=已完成；访问中再次命中即环。
  const state = new Array<0 | 1 | 2>(factories.length).fill(0);
  const stack: number[] = [];
  const order: number[] = [];

  const visit = (index: number): void => {
    if (state[index] === 2) return;
    if (state[index] === 1) {
      const start = stack.indexOf(index);
      const cycle = stack
        .slice(start)
        .concat(index)
        .map((item) => `"${factories[item].id}"`)
        .join(" -> ");
      throw new Error(`图层依赖成环: ${cycle}`);
    }
    state[index] = 1;
    stack.push(index);
    // 依赖按清单索引升序访问，保证同一份清单每次得到同一个顺序。
    for (const dependency of [...deps[index]].sort((a, b) => a - b)) visit(dependency);
    stack.pop();
    state[index] = 2;
    order.push(index);
  };

  for (let index = 0; index < factories.length; index++) visit(index);
  return order.map((index) => factories[index]);
}
