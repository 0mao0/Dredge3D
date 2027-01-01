import * as Cesium from "cesium";
import { M_PER_DEG_LAT, metersPerDegLon } from "../../core/geo";
import { makeWaterAxis } from "../../core/waterModel";

/** 水面局部平面坐标覆盖的经纬度范围。 */
export interface WaterRect {
  west: number;
  south: number;
  east: number;
  north: number;
}

/**
 * 水面网格的米制坐标框。默认是一个与任何地点无关的占位框（赤道附近），
 * 真正使用时由 runtime 在创建图层前用 configureWaterFrame(scene.site.bounds) 设置。
 */
export const WATER_RECT: WaterRect = { west: -1.6, south: -1.25, east: 1.6, north: 1.25 };
export const WATER_SIZE = new Cesium.Cartesian2(
  (WATER_RECT.east - WATER_RECT.west) * metersPerDegLon((WATER_RECT.south + WATER_RECT.north) / 2),
  (WATER_RECT.north - WATER_RECT.south) * M_PER_DEG_LAT,
);

/** 水面平面坐标的「米/度经度」（按水域中心纬度计算）。 */
let mPerDegLon = metersPerDegLon((WATER_RECT.south + WATER_RECT.north) / 2);

/**
 * 根据场景站点范围设置水面覆盖框：以 bounds 中心为心、1.5 倍范围向四周外扩，
 * 并按中心纬度换算经向米制。必须在创建水图层之前调用。
 */
export function configureWaterFrame(bounds: WaterRect): void {
  const width = Math.max(bounds.east - bounds.west, 1e-4);
  const height = Math.max(bounds.north - bounds.south, 1e-4);
  const cx = (bounds.west + bounds.east) / 2;
  const cy = (bounds.south + bounds.north) / 2;
  const halfW = Math.max(width * 0.75, 0.25);
  const halfH = Math.max(height * 0.75, 0.25);
  WATER_RECT.west = cx - halfW;
  WATER_RECT.east = cx + halfW;
  WATER_RECT.south = cy - halfH;
  WATER_RECT.north = cy + halfH;
  mPerDegLon = metersPerDegLon(cy);
  WATER_SIZE.x = (WATER_RECT.east - WATER_RECT.west) * mPerDegLon;
  WATER_SIZE.y = (WATER_RECT.north - WATER_RECT.south) * M_PER_DEG_LAT;
}

/** 当前水面平面坐标的「米/度经度」（供站点 ENU 与水面对齐用）。 */
export function waterMetersPerDegLon(): number {
  return mPerDegLon;
}

/** 使用与床面和堤 SDF 一致的区域米制坐标。 */
export function waterMeters(lon: number, lat: number): [number, number] {
  return [(lon - WATER_RECT.west) * mPerDegLon, (lat - WATER_RECT.south) * M_PER_DEG_LAT];
}

/** 地球平均半径（米），用于计算大跨度水面三角形的球面弦高下陷。 */
const EARTH_RADIUS_M = 6_371_000;

/**
 * 计算水面网格顶点为抵消球面弦高下陷所需的抬升量（米）。
 * 平面三角形在球面上会向球心方向下陷约 (dx² + dy²) / (8R)，
 * 远区 8192 m 网格下陷可达 2.6 m 以上，会钻入地球地形表面露出底图条带；
 * 按邻接跨度平方补偿并留 25% 余量，近区 8 m 网格抬升仅约 0.003 mm 可忽略。
 */
export function waterSagittaLift(dx: number, dy: number): number {
  return ((dx * dx + dy * dy) / (8 * EARTH_RADIUS_M)) * 1.25;
}

/**
 * 一个连续索引网格覆盖全域，近密远疏，无重叠补丁或 T 型边界。
 * 行列三角函数预计算并直接按索引写入 TypedArray，消除重建时的海量临时数组 GC 抖动。
 */
export function buildWaterMesh(focus: Cesium.Cartesian2): Cesium.Geometry {
  const xs = makeWaterAxis(0, WATER_SIZE.x, focus.x);
  const ys = makeWaterAxis(0, WATER_SIZE.y, focus.y);
  const nxCount = xs.length;
  const nyCount = ys.length;
  const count = nxCount * nyCount;
  const positions = new Float64Array(count * 3);
  const normals = new Float32Array(count * 3);
  const st = new Float32Array(count * 2);

  const degToRad = Math.PI / 180;
  const rx2 = Cesium.Ellipsoid.WGS84.radiiSquared.x;
  const rz2 = Cesium.Ellipsoid.WGS84.radiiSquared.z;
  const h = 0.08;
  const invSizeX = 1 / WATER_SIZE.x;
  const invSizeY = 1 / WATER_SIZE.y;

  const cosLon = new Float64Array(nxCount);
  const sinLon = new Float64Array(nxCount);
  const stX = new Float32Array(nxCount);
  // 每列最大邻接跨度平方：用于球面弦高补偿，避免远区大三角形钻入地球表面。
  const colSpan2 = new Float64Array(nxCount);
  for (let x = 0; x < nxCount; x++) {
    const lon = (WATER_RECT.west + xs[x] / mPerDegLon) * degToRad;
    cosLon[x] = Math.cos(lon);
    sinLon[x] = Math.sin(lon);
    stX[x] = xs[x] * invSizeX;
    const left = x > 0 ? xs[x] - xs[x - 1] : 0;
    const right = x < nxCount - 1 ? xs[x + 1] - xs[x] : 0;
    const span = Math.max(left, right);
    colSpan2[x] = span * span;
  }
  // 每行最大邻接跨度平方（与列同理）。
  const rowSpan2 = new Float64Array(nyCount);
  for (let y = 0; y < nyCount; y++) {
    const down = y > 0 ? ys[y] - ys[y - 1] : 0;
    const up = y < nyCount - 1 ? ys[y + 1] - ys[y] : 0;
    const span = Math.max(down, up);
    rowSpan2[y] = span * span;
  }

  let pOff = 0;
  let sOff = 0;
  for (let y = 0; y < nyCount; y++) {
    const lat = (WATER_RECT.south + ys[y] / M_PER_DEG_LAT) * degToRad;
    const cLat = Math.cos(lat);
    const sLat = Math.sin(lat);
    // WGS84 椭球面法线与位置：gamma = sqrt(a^2 cos^2(lat) + b^2 sin^2(lat)) 仅随行变化
    const invGamma = 1 / Math.sqrt(rx2 * cLat * cLat + rz2 * sLat * sLat);
    // 靠近网格边缘的最后 3 圈顶点将弦高抬升平滑衰减归 0，且总抬升对称封顶，防止外缘大三角形越过地平线露出台阶。
    const rowEdgeFade = Math.min(1, Math.min(y, nyCount - 1 - y) / 3);
    const stY = ys[y] * invSizeY;
    for (let x = 0; x < nxCount; x++) {
      const cLon = cosLon[x];
      const sLon = sinLon[x];
      const colEdgeFade = Math.min(1, Math.min(x, nxCount - 1 - x) / 3);
      const edgeFade = Math.min(rowEdgeFade, colEdgeFade);
      const lift = Math.min(((rowSpan2[y] + colSpan2[x]) / (8 * EARTH_RADIUS_M)) * 1.25 * edgeFade, 2.2);
      // 顶点高度＝基准 0.08m ＋ 行列球面弦高补偿（近区可忽略，远区托起大三角形中腹）。
      const hv = h + lift;
      const rHoriz = (rx2 * invGamma + hv) * cLat;
      const pz = (rz2 * invGamma + hv) * sLat;
      positions[pOff] = rHoriz * cLon;
      positions[pOff + 1] = rHoriz * sLon;
      positions[pOff + 2] = pz;
      normals[pOff] = cLat * cLon;
      normals[pOff + 1] = cLat * sLon;
      normals[pOff + 2] = sLat;
      pOff += 3;
      st[sOff] = stX[x];
      st[sOff + 1] = stY;
      sOff += 2;
    }
  }

  const indices = new Uint32Array((nxCount - 1) * (nyCount - 1) * 6);
  let k = 0;
  for (let y = 0; y < nyCount - 1; y++) {
    const row = y * nxCount;
    for (let x = 0; x < nxCount - 1; x++) {
      const a = row + x;
      const b = a + 1;
      const c = a + nxCount;
      const d = c + 1;
      indices[k] = a;
      indices[k + 1] = b;
      indices[k + 2] = c;
      indices[k + 3] = b;
      indices[k + 4] = d;
      indices[k + 5] = c;
      k += 6;
    }
  }
  return new Cesium.Geometry({
    attributes: {
      position: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.DOUBLE, componentsPerAttribute: 3, values: positions }),
      normal: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 3, values: normals }),
      st: new Cesium.GeometryAttribute({ componentDatatype: Cesium.ComponentDatatype.FLOAT, componentsPerAttribute: 2, values: st }),
    } as Cesium.GeometryAttributes,
    indices,
    primitiveType: Cesium.PrimitiveType.TRIANGLES,
    boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
  });
}
