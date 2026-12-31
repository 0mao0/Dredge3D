import * as Cesium from "cesium";
import type { Layer, LayerFactory } from "../core/layer";
import type { LayerContext, SeaBedSource } from "../core/context";

/** bathy.json 契约：规则网格海床高程（米，相对基准面）。 */
interface BathyFile {
  bounds: { west: number; south: number; east: number; north: number };
  nx: number;
  ny: number;
  heights: number[];
}

const TILE = 64;

/** 双线性采样 bathy；越界返回深海底值。 */
function sampler(bathy: BathyFile) {
  const { west, south, east, north } = bathy.bounds;
  const { nx, ny, heights } = bathy;
  const deep = heights.reduce((a, b) => Math.min(a, b), Infinity);
  return (lon: number, lat: number, exaggeration: number): number => {
    if (lon < west || lon > east || lat < south || lat > north) return deep * exaggeration;
    const fx = ((lon - west) / (east - west)) * (nx - 1);
    const fy = ((north - lat) / (north - south)) * (ny - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, nx - 1);
    const y1 = Math.min(y0 + 1, ny - 1);
    const tx = fx - x0;
    const ty = fy - y0;
    const h00 = heights[y0 * nx + x0];
    const h10 = heights[y0 * nx + x1];
    const h01 = heights[y1 * nx + x0];
    const h11 = heights[y1 * nx + x1];
    const top = h00 + (h10 - h00) * tx;
    const bottom = h01 + (h11 - h01) * tx;
    return (top + (bottom - top) * ty) * exaggeration;
  };
}

/** 烘焙水文床面高程图（行 0＝北），供水面 shader 做浅滩青绿与贴滩白沫。 */
function bakeBed(bathy: BathyFile): SeaBedSource {
  const { nx, ny, heights, bounds } = bathy;
  let lo = Infinity;
  let hi = -Infinity;
  for (const h of heights) {
    if (h < lo) lo = h;
    if (h > hi) hi = h;
  }
  const span = hi - lo || 1;
  const canvas = document.createElement("canvas");
  canvas.width = nx;
  canvas.height = ny;
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) throw new Error("bathy bed canvas 2d context missing");
  const image = ctx2d.createImageData(nx, ny);
  for (let j = 0; j < ny; j += 1) {
    const src = (ny - 1 - j) * nx;
    for (let i = 0; i < nx; i += 1) {
      const v = Math.round(((heights[src + i] - lo) / span) * 255);
      const o = (j * nx + i) * 4;
      image.data[o] = v;
      image.data[o + 1] = v;
      image.data[o + 2] = v;
      image.data[o + 3] = 255;
    }
  }
  ctx2d.putImageData(image, 0, 0);
  return { heightCanvas: canvas, bounds: { ...bounds }, hLo: lo, hHi: hi };
}

const NOOP: Layer = { setVisible: () => {} };

/**
 * 海床地形层工厂：由宿主或仓储层注入解析后的 BathyFile（不在引擎内直接 fetch，
 * 满足 dep-scan R4 边界约束），将其接成 CustomHeightmapTerrainProvider 并烘焙
 * 水文床面高程图挂给水面层。未提供数据时静默返回 NOOP。
 */
export function createBathyTerrainLayer(bathy?: BathyFile | null): LayerFactory {
  return {
    id: "bathy-terrain",
    label: "海床地形",
    domain: "submerged",
    defaultVisible: true,
    create: async (ctx: LayerContext): Promise<Layer> => {
      if (!bathy) return NOOP;
      const sample = sampler(bathy);
      const previous = ctx.viewer.scene.globe.terrainProvider;
      const provider = new Cesium.CustomHeightmapTerrainProvider({
        width: TILE,
        height: TILE,
        callback: (x, y, level) => {
          const rect = provider.tilingScheme.tileXYToRectangle(x, y, level);
          const out = new Float32Array(TILE * TILE);
          for (let row = 0; row < TILE; row += 1) {
            const lat = rect.north - ((rect.north - rect.south) * row) / (TILE - 1);
            for (let col = 0; col < TILE; col += 1) {
              const lon = rect.west + ((rect.east - rect.west) * col) / (TILE - 1);
              out[row * TILE + col] = sample(lon, lat, ctx.exaggeration);
            }
          }
          return out;
        },
      });
      ctx.viewer.scene.globe.terrainProvider = provider;
      ctx.hydrology?.setBed(bakeBed(bathy));
      return {
        setVisible(visible: boolean) {
          ctx.viewer.scene.globe.terrainProvider = visible ? provider : previous;
        },
        dispose() {
          ctx.hydrology?.setBed(null);
          ctx.viewer.scene.globe.terrainProvider = previous;
        },
      };
    },
  };
}

/** 缺省海床地形层（无注入数据时静默 no-op）。 */
export const bathyTerrainLayer: LayerFactory = createBathyTerrainLayer(null);