/**
 * 经纬度↔米制换算的唯一定义。
 *
 * 口径：米/度经度随纬度变化，必须按使用纬度的余弦取（metersPerDegLon）；
 * 米/度纬度在局部范围内视为常数 110540。引擎不绑定任何具体纬度。
 */
export const M_PER_DEG_LAT = 110540;

/** 给定纬度（度）下的「米/度经度」。 */
export function metersPerDegLon(latDeg: number): number {
  return 111320 * Math.cos((latDeg * Math.PI) / 180);
}
