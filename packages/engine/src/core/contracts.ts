/**
 * 跨模块共享的最小契约：只放接口，不放实现与常量。
 * 谁的实现都不引——这样 data 侧可以实现 sand 用的流速源，
 * 而 data 不必反向 import sand。
 */

/** 施工时刻的潮流流速源；覆盖范围外返回 null，由调用方回退。 */
export interface CurrentProvider {
  covers?(projectMs: number): boolean;
  sample(
    projectMs: number,
    lon: number,
    lat: number,
  ): { velocityEastMps: number; velocityNorthMps: number } | null;
}
