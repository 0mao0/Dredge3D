/**
 * ArcGIS 地形提供器可用性修补（纯函数，不依赖 Cesium / DOM，便于单测）。
 *
 * Cesium 1.146 初始化 ArcGISTiledElevationTerrainProvider 时只给 `_tilesAvailable`
 * 建立了 level 0 根节点，却未给 `_tilesAvailabilityLoaded` 建立根节点；导致
 * `addAvailableTileRange` 因 `_rootNodes.length === 0` 静默空转，无数据区 tilemap
 * 请求永不落缓存、每帧重复轮询（实测单个 URL 重复 481 次）。此处补齐 level 0
 * 根节点，使已加载可用性范围能正常写入并命中缓存。
 */

/** ArcGIS WorldElevation3D 有效地形上限层级（国内公开 DEM 约 30 m，L13 已达原生精度；更高层级由 Cesium 瞬时上采样，不再阻塞高清卫片）。 */
const MAX_ARCGIS_TERRAIN_LEVEL = 13;
/** ArcGIS WorldElevation3D 全球完整覆盖的基础层级，跳过串行海外 tilemap 探测。 */
const GLOBAL_PREWARMED_LEVEL = 10;

/**
 * 修补 ArcGIS 地形提供器缺失的 level 0 可用性根节点，并优化地形层级探测：
 * 1) 补齐 `_tilesAvailabilityLoaded` 根节点，彻底消除无数据区 tilemap 死循环；
 * 2) 封顶地形请求层级至 L13（L14~L17 由高分辨率卫片直接叠加在瞬时上采样地形网格上），
 *    避免上百个海外地形请求阻塞国内高德/Esri 卫片上屏。
 *
 * @param provider ArcGISTiledElevationTerrainProvider 实例（以结构化字段访问内部状态）。
 * @returns 是否执行了修补（已存在根节点或结构不符时返回 false）。
 */
export function patchArcGisTilemapAvailability(provider: unknown): boolean {
  const p = provider as {
    _tilesAvailabilityLoaded?: {
      _rootNodes?: unknown[];
      addAvailableTileRange?: (
        level: number,
        startX: number,
        startY: number,
        endX: number,
        endY: number,
      ) => void;
    };
    _tilesAvailable?: {
      _rootNodes?: Array<{ x: number; y: number }>;
    };
    tilingScheme?: {
      getNumberOfXTilesAtLevel?: (level: number) => number;
      getNumberOfYTilesAtLevel?: (level: number) => number;
    };
    getTileDataAvailable?: (x: number, y: number, level: number) => boolean | undefined;
    __dredge3dTerrainFastPatched?: boolean;
  } | null;
  if (!p) return false;

  // 加速地形可用性查询：0..10 级全球直通免海外 tilemap 往返，>13 级交由上采样避免阻塞 z14~z17 卫片。
  if (typeof p.getTileDataAvailable === "function" && !p.__dredge3dTerrainFastPatched) {
    const origAvail = p.getTileDataAvailable.bind(p);
    p.getTileDataAvailable = (x: number, y: number, level: number): boolean | undefined => {
      if (level > MAX_ARCGIS_TERRAIN_LEVEL) return false;
      if (level <= GLOBAL_PREWARMED_LEVEL) return true;
      return origAvail(x, y, level);
    };
    p.__dredge3dTerrainFastPatched = true;
  }

  const loaded = p._tilesAvailabilityLoaded;
  if (!loaded || !Array.isArray(loaded._rootNodes) || loaded._rootNodes.length > 0) return false;
  if (typeof loaded.addAvailableTileRange !== "function") return false;
  const availableRoots = p._tilesAvailable?._rootNodes;
  if (Array.isArray(availableRoots) && availableRoots.length > 0) {
    for (const node of availableRoots) {
      loaded.addAvailableTileRange(0, node.x, node.y, node.x, node.y);
    }
    return true;
  }
  const nx = p.tilingScheme?.getNumberOfXTilesAtLevel?.(0) ?? 2;
  const ny = p.tilingScheme?.getNumberOfYTilesAtLevel?.(0) ?? 1;
  loaded.addAvailableTileRange(0, 0, 0, nx - 1, ny - 1);
  return true;
}
