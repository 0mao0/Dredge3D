import type { TideTableSpec } from "./repo";

let installed: TideTableSpec | null = null;
const DEG = Math.PI / 180;

/** 主线程场景启动时安装当前内容包潮表；Worker 必须显式传 table，不能使用该模块状态。 */
export function installTideTableModel(table: TideTableSpec): void {
  installed = table;
}

/** 任意 UTC 毫秒 → 水位米（吴淞高程）。显式 table 优先，不读取 DOM 或项目常量。 */
export function tideDeltaM(msUtc: number, table?: TideTableSpec): number {
  const source = table ?? installed;
  if (!source) throw new Error("潮表未安装：请经 SiteRepository 提供当前内容包 tide.json");
  const t = (msUtc - source.epochMs) / 3.6e6;
  let h = source.z0Cm;
  for (const c of source.constituents) h += c.a * Math.cos((c.w * t + c.p) * DEG);
  const n = source.residualsCm.length;
  // 通用引擎默认内容没有潮汐残差表（或项目未提供潮汐数据）：不能除以 0 / 读取 undefined
  // 产生 NaN（会让水面高程与整屏着色变成 NaN → 黑屏）。无残差时按静水位处理。
  if (n === 0) return h / 100 - source.datumOffsetM;
  const stepH = source.cycleHours / n;
  const u = (((t % source.cycleHours) + source.cycleHours) % source.cycleHours) / stepH;
  const i0 = Math.floor(u);
  const f = u - i0;
  const residual = source.residualsCm[i0 % n]! * (1 - f) + source.residualsCm[(i0 + 1) % n]! * f;
  return (h + residual) / 100 - source.datumOffsetM;
}
