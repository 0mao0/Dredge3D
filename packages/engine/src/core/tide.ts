/**
 * 真实潮位运行时：当前内容包 tide.json（经 SiteRepository 安装），
 * 按北京时间墙钟每 30 分钟换档一次（UTC 毫秒 30min 分桶与北京对齐）。
 *
 * 消费协议：
 * - tideState.delta = 实时水位（真实米，吴淞高程，与床面/堤顶同基准），每帧热读取；
 * - GLSL 侧走 u_seaZ uniform（水深/水线泡沫，真实米）；
 * - 水面几何走 modelMatrix 垂直平移（同样真实米——泥面高程未夸张，
 *   水线交线与泡沫带必须同口径，乘垂直夸张会错位）。
 */
import { debugHook } from "./debug";
import type { TideTableSpec } from "./repo";
import { tideDeltaM, installTideTableModel } from "./tideMath";

export { tideDeltaM } from "./tideMath";

const BUCKET_MS = 30 * 60_000;

/** 实时水位（米，吴淞高程）与当前 30 分钟分桶号。 */
export const tideState = { delta: 0, bucket: -1 };

/** 安装内容包潮表并失效实时/施工缓存，避免同页重建继续使用旧项目水位。 */
export function installTideTable(table: TideTableSpec): void {
  installTideTableModel(table);
  tideState.bucket = -1;
}

let overrideMs: number | null = null; // __tide.jump 钉住调试时刻

/** 推进 30 分钟分桶；换档时重算 delta 并返回 true（调用方只在 true 时写场景）。 */
export function tideTick(msUtc: number = Date.now()): boolean {
  const bucket = Math.floor((overrideMs ?? msUtc) / BUCKET_MS);
  if (bucket === tideState.bucket) return false;
  tideState.bucket = bucket;
  tideState.delta = tideDeltaM(bucket * BUCKET_MS);
  return true;
}

/** 施工回放专用：不做 30 分钟分桶，保证与模型 projectMs 完全一致。 */
export function tideTickExact(msUtc: number): boolean {
  if (tideState.bucket === msUtc) return false;
  tideState.bucket = msUtc;
  tideState.delta = tideDeltaM(msUtc);
  return true;
}

/** 验收钩子：window.__tide。jump 钉住任意 ISO 时刻，release 回真实时钟。 */
export function installTideDebug(): void {
  debugHook("__tide", {
    state: tideState,
    at: (iso: string) => tideDeltaM(Date.parse(iso)),
    jump(iso: string) {
      overrideMs = Date.parse(iso);
      tideState.bucket = -1;
      tideTick();
    },
    release() {
      overrideMs = null;
      tideState.bucket = -1;
      tideTick();
    },
  });
}
