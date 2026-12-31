/**
 * 堤体断面的唯一纯函数来源（无 Cesium/DOM）：
 * - 梯形断面顶面高程：管线贴附、地形服务共用；
 * - 量测口径的「堤顶读数」：距轴线 ≤16m 取堤顶高程。
 * 几何（dikeMesh）与 GLSL SDF（dikeBed）继续从 dikeProfile 的同一组常数生成。
 */
import { DIKE_BASE_H, DIKE_BASE_HALF, DIKE_CREST_HALF } from "./dikeProfile";
import { M_PER_DEG_LAT, metersPerDegLon } from "./geo";
import type { DikeSpec } from "./repo";

type Seg = { ax: number; ay: number; bx: number; by: number; crest: number };
export type PreparedDikeSection = {
  /** 本堤所在纬度的「米/度经度」，与局部平面投影配套。 */
  mLon: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  segs: Seg[];
};

/** 堤顶平台半宽 → 坡脚半宽之间的坡长（米）。 */
const DIKE_SLOPE_HALF = DIKE_BASE_HALF - DIKE_CREST_HALF;
/** 量测「堤顶」读数的判定半宽（米）：点在轴线此范围内视为落在堤上。 */
export const DIKE_READING_HALF_M = 16;

/** 堤轴线段预转米制（含包围盒，盒外一次判定即跳过）。 */
export function prepareDikeSections(dikes: readonly DikeSpec[]): PreparedDikeSection[] {
  return dikes
    .map((dike) => {
      const segs: Seg[] = [];
      const xs: number[] = [];
      const ys: number[] = [];
      const mLon = metersPerDegLon(dike.points.reduce((sum, p) => sum + p[1], 0) / dike.points.length);
      for (let i = 0; i + 1 < dike.points.length; i++) {
        const [lon0, lat0] = dike.points[i];
        const [lon1, lat1] = dike.points[i + 1];
        const ax = lon0 * mLon;
        const ay = lat0 * M_PER_DEG_LAT;
        const bx = lon1 * mLon;
        const by = lat1 * M_PER_DEG_LAT;
        segs.push({ ax, ay, bx, by, crest: dike.crest });
        xs.push(ax, bx);
        ys.push(ay, by);
      }
      return {
        mLon,
        minX: Math.min(...xs) - DIKE_BASE_HALF,
        maxX: Math.max(...xs) + DIKE_BASE_HALF,
        minY: Math.min(...ys) - DIKE_BASE_HALF,
        maxY: Math.max(...ys) + DIKE_BASE_HALF,
        segs,
      };
    })
    .filter((dike) => dike.segs.length > 0);
}

function distanceToSegment(px: number, py: number, seg: Seg): number {
  const dx = seg.bx - seg.ax;
  const dy = seg.by - seg.ay;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq <= 0 ? 0 : Math.max(0, Math.min(1, ((px - seg.ax) * dx + (py - seg.ay) * dy) / lengthSq));
  return Math.hypot(px - (seg.ax + t * dx), py - (seg.ay + t * dy));
}

/** 该点在堤体断面上的顶面场景高度；不在任何堤身范围内返回 null。 */
export function dikeTopSceneZ(
  prepared: readonly PreparedDikeSection[],
  lon: number,
  lat: number,
  scale: number,
): number | null {
  const y = lat * M_PER_DEG_LAT;
  let best: number | null = null;
  for (const dike of prepared) {
    const x = lon * dike.mLon;
    if (x < dike.minX || x > dike.maxX || y < dike.minY || y > dike.maxY) continue;
    for (const seg of dike.segs) {
      const distance = distanceToSegment(x, y, seg);
      if (distance > DIKE_BASE_HALF) continue;
      // 梯形断面：顶宽内取堤顶，坡段线性收到坡脚高程。
      const top = distance <= DIKE_CREST_HALF
        ? seg.crest
        : seg.crest - (seg.crest - DIKE_BASE_H) * (distance - DIKE_CREST_HALF) / DIKE_SLOPE_HALF;
      const z = top * scale;
      if (best === null || z > best) best = z;
    }
  }
  return best;
}

/** 点到折线的最小水平距离（米）。 */
function distToPolylineM(lon: number, lat: number, pts: [number, number][]): number {
  const mLon = metersPerDegLon(pts.reduce((sum, p) => sum + p[1], 0) / pts.length);
  const px = lon * mLon;
  const py = lat * M_PER_DEG_LAT;
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const x1 = pts[i][0] * mLon, y1 = pts[i][1] * M_PER_DEG_LAT;
    const x2 = pts[i + 1][0] * mLon, y2 = pts[i + 1][1] * M_PER_DEG_LAT;
    const vx = x2 - x1, vy = y2 - y1;
    const len2 = vx * vx + vy * vy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((px - x1) * vx + (py - y1) * vy) / len2)) : 0;
    best = Math.min(best, Math.hypot(px - (x1 + vx * t), py - (y1 + vy * t)));
  }
  return best;
}

/** 最近的一条在范围内的堤顶高程，或 null（不在任何堤上）。量测读数专用口径。 */
export function nearestDikeCrestM(
  lon: number,
  lat: number,
  dikes: readonly DikeSpec[],
  onHalfM: number = DIKE_READING_HALF_M,
): number | null {
  let best = onHalfM + 1;
  let crest: number | null = null;
  for (const dike of dikes) {
    const dist = distToPolylineM(lon, lat, dike.points);
    if (dist <= onHalfM && dist < best) {
      best = dist;
      crest = dike.crest;
    }
  }
  return crest;
}
