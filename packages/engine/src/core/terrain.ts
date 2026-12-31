/**
 * 地形服务：高程读数的唯一入口。
 *
 * 数据仍来自现有图层槽位（mudline 的 seafloor、砂面的 fillSurface、水面的 seaSurfaceZ、
 * SiteRepository 的堤线），但消费方不再各自拼 max / 各写一份堤断面：
 * 管线贴附、网格/堤线贴砂、船舶与水线、量测读数、surface-changed 节流全部走这里。
 *
 * 零行为变化：各方法逐条复刻原有取数口径（含 NaN 守卫与 1.2m 保底）。
 */
import type { LayerContext } from "./context";
import { dikeTopSceneZ, nearestDikeCrestM, prepareDikeSections, type PreparedDikeSection } from "./dikeSection";
import type { DikeSpec } from "./repo";

export interface FillSample {
  covered: boolean;
  /** 砂面原始高程（米，未乘夸张）；无砂面数据 null */
  bottomAt: number | null;
  /** 砂面场景高度（米，已乘夸张）；无砂面 null */
  sceneZ: number | null;
}

export interface TerrainRow {
  name: string;
  value: number;
  plain?: boolean;
}

export interface SurfaceSubscriptionOptions {
  /** 最小刷新间隔（毫秒）；给函数则每次事件现算（如播放时 10s、平时 0）。 */
  minIntervalMs?: number | (() => number);
}

export interface TerrainService {
  /** 原泥面高程（米，未乘夸张）。 */
  bedAt(lon: number, lat: number): number | null;
  /** 砂面采样（覆盖、原始高程、场景高度）。 */
  fillSample(lon: number, lat: number): FillSample;
  /** 堤顶梯形断面场景高度（米，已乘夸张）；不在堤身 null。 */
  dikeTopAt(lon: number, lat: number): number | null;
  /** 量测口径的堤顶读数（距轴线 ≤16m 取 crest）。 */
  dikeCrestNear(lon: number, lat: number): number | null;
  /** 贴砂面高度（仅砂面覆盖区内，+lift）；用于堤线/网格线重贴。 */
  drapeZ(lon: number, lat: number, lift?: number): number | null;
  /** 水面场景高度（米）；水面关闭时 null。 */
  waterZ(): number | null;
  /** 砂/滩/堤/水取最高（场景米），保底 fallback。 */
  topSceneZ(lon: number, lat: number, fallback?: number): number;
  /** 量测卡读数行：滩面 → 砂面 → 砂厚 → 堤顶 → 水面。 */
  readout(lon: number, lat: number): TerrainRow[];
  /** 地表版本号：砂面重建/显隐变化时 +1；消费方据此跳过重复重贴。 */
  surfaceVersion(): number;
  /** 订阅地表变化（按版本去重 + 可选最小间隔）。 */
  subscribeSurface(callback: (version: number) => void, options?: SurfaceSubscriptionOptions): () => void;
}

export function createTerrain(ctx: LayerContext): TerrainService {
  let sectionsCache: { dikes: readonly DikeSpec[]; sections: PreparedDikeSection[] } | null = null;
  const sections = (): PreparedDikeSection[] => {
    const dikes = ctx.repo.dikes();
    if (!sectionsCache || sectionsCache.dikes !== dikes) {
      sectionsCache = { dikes, sections: prepareDikeSections(dikes) };
    }
    return sectionsCache.sections;
  };

  const bedAt = (lon: number, lat: number): number | null =>
    ctx.seafloor ? ctx.seafloor.bottomAt(lon, lat) : null;

  const fillSample = (lon: number, lat: number): FillSample => {
    const fill = ctx.fillSurface;
    if (!fill) return { covered: false, bottomAt: null, sceneZ: null };
    return {
      covered: fill.covers?.(lon, lat) ?? false,
      bottomAt: fill.bottomAt?.(lon, lat) ?? null,
      sceneZ: fill.sceneZ?.(lon, lat) ?? null,
    };
  };

  const waterZ = (): number | null => (ctx.hydrology?.isOn() ? ctx.hydrology.waterZ() : null);

  const dikeTopAt = (lon: number, lat: number): number | null =>
    dikeTopSceneZ(sections(), lon, lat, ctx.exaggeration);

  const dikeCrestNear = (lon: number, lat: number): number | null =>
    nearestDikeCrestM(lon, lat, ctx.repo.dikes());

  const drapeZ = (lon: number, lat: number, lift = 1.5): number | null => {
    const fill = fillSample(lon, lat);
    if (!fill.covered || fill.sceneZ === null) return null;
    return fill.sceneZ + lift;
  };

  const topSceneZ = (lon: number, lat: number, fallback = 1.2): number => {
    // fallback 只是「一个面都没有」时的兜底，不能当起点——否则比它低的
    // 滩面/海底永远被压掉，管子会悬在 fallback 高度（关水即暴露）。
    let z = Number.NEGATIVE_INFINITY;
    const fill = ctx.fillSurface?.sceneZ?.(lon, lat);
    if (fill !== null && fill !== undefined && Number.isFinite(fill)) z = Math.max(z, fill);
    const bed = bedAt(lon, lat);
    if (bed !== null && Number.isFinite(bed)) z = Math.max(z, bed * ctx.exaggeration);
    const dike = dikeTopAt(lon, lat);
    if (dike !== null) z = Math.max(z, dike);
    const water = waterZ();
    if (water !== null && Number.isFinite(water)) z = Math.max(z, water);
    return Number.isFinite(z) ? z : fallback;
  };

  const readout = (lon: number, lat: number): TerrainRow[] => {
    const rows: TerrainRow[] = [];
    const mud = bedAt(lon, lat);
    if (mud !== null) rows.push({ name: "滩面", value: mud });
    const fill = fillSample(lon, lat);
    if (fill.covered && fill.sceneZ !== null) {
      const sand = fill.sceneZ / ctx.exaggeration;
      rows.push({ name: "砂面", value: sand });
      if (mud !== null && sand - mud >= 0.01) rows.push({ name: "砂厚", value: sand - mud, plain: true });
    }
    const crest = dikeCrestNear(lon, lat);
    if (crest !== null) rows.push({ name: "堤顶", value: crest });
    // 原口径：最高实体面低于 0m（静海面）时补一行水面读数。
    if (rows.length && Math.max(...rows.map((row) => row.value)) < 0) {
      rows.push({ name: "水面", value: 0 });
    }
    return rows;
  };

  const subscribeSurface = (
    callback: (version: number) => void,
    options?: SurfaceSubscriptionOptions,
  ): (() => void) => {
    let lastVersion = -1;
    let lastAt = 0;
    return ctx.events.on("surface-changed", () => {
      const version = ctx.surfaceVersion;
      if (version === lastVersion) return;
      const interval =
        typeof options?.minIntervalMs === "function"
          ? options.minIntervalMs()
          : (options?.minIntervalMs ?? 0);
      const now = performance.now();
      if (interval > 0 && now - lastAt < interval) return;
      lastVersion = version;
      lastAt = now;
      callback(version);
    });
  };

  return {
    bedAt,
    fillSample,
    dikeTopAt,
    dikeCrestNear,
    drapeZ,
    waterZ,
    topSceneZ,
    readout,
    surfaceVersion: () => ctx.surfaceVersion,
    subscribeSurface,
  };
}
