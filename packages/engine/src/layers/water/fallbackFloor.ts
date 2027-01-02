import * as Cesium from "cesium";
import { SAND_GLSL } from "../../core/sandGlsl";

/**
 * 3D 起伏浅海海底兜底地形：
 * - 在真测深滩面（bathy-terrain）未加载或纯引擎演示场景下，构建带自然浅海沙道、两侧起伏沙丘与
 *   低矮泥沙礁坡的 3D 海底网格，为水下焦散、光柱、阴影与本土水草/鱼群提供真实立体载体；
 * - 一旦真测深滩面图元就绪即自动让位，不破坏既有插件架构；
 * - 采用步进锁定锚定（离开 > 65m 才重锚），水下自由漫游时地形与水草/礁石纹丝不动。
 */

export const FALLBACK_FLOOR_HALF = 160; // 半边长（米，覆盖 320m × 320m）
const HALF = FALLBACK_FLOOR_HALF;
const CELLS = 72;
/** 兜底基准深度：水面下 8m（沙道最深约 -8.6m，两侧沙丘隆起至约 -4.5m，绝不穿出水面）。 */
export const FALLBACK_FLOOR_DEPTH = 8;
const DEPTH = FALLBACK_FLOOR_DEPTH;

/**
 * 同源解析 3D 海底沙丘与浅滩水道高程（米，相对基准深度 wz - DEPTH）：
 * - 沿西南-东北轴向形成约 15m 宽的蜿蜒浅海沙道，保证镜头前方视野通透直通远海蓝雾；
 * - 两侧柔和隆起 1.6~3.4m 的自然沙丘与泥沙浅滩坡，叠多尺度沙垄起伏，为水草丛与礁石提供立体着生面；
 * - 导出供水下水草/礁石模块共享，确保全部生态体严丝合缝扎根于沙面零悬空。
 */
export function fallbackSeabedOffset(dx: number, dy: number): number {
  const r = Math.hypot(dx, dy);
  // 边缘 115..155m 平滑回归 0，避免边界出现硬台阶
  const edgeFade = 1.0 - Cesium.Math.clamp((r - 115) / 40, 0, 1);
  // 旋转到西南-东北主水道坐标系（适配 uwTerrain heading≈215° 的黄金纵深构图）
  const u = dx * 0.58 + dy * 0.815;
  const v = -dx * 0.815 + dy * 0.58;
  const meander = 3.8 * Math.sin(u * 0.036 + 0.4) + 1.8 * Math.cos(u * 0.075);
  const bankDist = Math.abs(v - meander);
  // 两侧柔和舒展的浅滩沙丘（放宽过渡带至 34m，避免形成生硬直棱阶梯）
  const bankT = Cesium.Math.clamp((bankDist - 6.0) / 34.0, 0, 1);
  const bankSmooth = bankT * bankT * (3 - 2 * bankT);
  const duneMound =
    bankSmooth * (2.10 + 0.72 * Math.sin(u * 0.068 + v * 0.048) + 0.48 * Math.cos(u * 0.105 - v * 0.092));
  // 中心水道微凹 + 有机柔和沙丘缓波
  const channelDip = -0.45 * Math.exp(-(bankDist * bankDist) / 68.0);
  const ripples =
    0.26 * Math.sin(dx * 0.11 + dy * 0.07 + Math.sin(dy * 0.045) * 1.6) +
    0.16 * Math.cos(dx * 0.17 - dy * 0.14) +
    0.08 * Math.sin(dx * 0.34 + dy * 0.29);
  const raw = (duneMound + channelDip + ripples) * edgeFade;
  return Cesium.Math.clamp(raw, -1.2, 3.4);
}

const FALLBACK_VERTEX = /* glsl */ `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec2 st;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec2 v_st;
void main() {
  vec4 p = czm_translateRelativeToEye(position3DHigh, position3DLow);
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_st = st;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
  czm_vertexLogDepth();
}
`;

const FALLBACK_MATERIAL = /* glsl */ `
${SAND_GLSL}
uniform float u_depthBelow;
uniform float u_light;
uniform float u_sediment;
czm_material czm_getMaterial(czm_materialInput input0) {
  czm_material m = czm_getDefaultMaterial(input0);
  vec2 p = input0.st * ${(HALF * 2).toFixed(1)};
  // 真实 3D 沙丘法线受光：写入 m.emission 并置 m.diffuse=0，彻底避开 Cesium czm_phong 二次乘暗导致背光面死黑。
  vec3 nEC = normalize(input0.normalEC);
  vec3 sunEC = normalize(czm_sunDirectionEC);
  float ndl = max(dot(nEC, sunEC), 0.0);
  float wrapLit = clamp(dot(nEC, sunEC) * 0.5 + 0.5, 0.0, 1.0);
  // 沙丘细砂纹 + 少量礁砾坡面斑块，按 u_sediment 适配海边细砂(0)/常规近海(0.5)/崇明泥沙(1)
  vec3 alb = uwBedSedimentTyped(p, u_depthBelow, u_sediment);
  float slopeSteep = clamp(1.0 - max(dot(nEC, sunEC * 0.35 + vec3(0.0, 0.0, 0.94)), 0.0), 0.0, 1.0);
  float rockPatch = smoothstep(0.60, 0.86, sandNoise(p * 0.16) * 0.65 + sandNoise(p * 0.48) * 0.35) * smoothstep(0.06, 0.30, slopeSteep);
  vec3 rockCol = mix(vec3(0.32, 0.36, 0.34), vec3(0.36, 0.33, 0.25), u_sediment);
  alb = mix(alb, rockCol, rockPatch * 0.45);
  // 浅海 360° 水体天光散射基底（背阴坡依然清透青绿而非死黑）+ 暖日光直射（阳坡温暖明亮）
  vec3 amb = vec3(0.46, 0.62, 0.66) * (0.72 + 0.28 * wrapLit);
  vec3 direct = vec3(0.76, 0.72, 0.60) * ndl;
  m.diffuse = vec3(0.0);
  m.emission = alb * (amb + direct) * u_light;
  m.specular = 0.0;
  m.alpha = 1.0;
  return m;
}
`;

export interface FallbackFloorAnchor {
  lon: number;
  lat: number;
  waterZ: number;
  active: boolean;
}

/** 建 3D 起伏浅海兜底海底；返回高程、底质控制、锚点快照与 dispose。真滩面图元就绪后自动隐藏。 */
export function createFallbackFloor(
  viewer: Cesium.Viewer,
  waterZ: () => number,
  site: { lon: number; lat: number },
) {
  const scene = viewer.scene;
  const positions = new Float64Array((CELLS + 1) * (CELLS + 1) * 3);
  const normals = new Float32Array((CELLS + 1) * (CELLS + 1) * 3);
  const st = new Float32Array((CELLS + 1) * (CELLS + 1) * 2);
  const refCenter = Cesium.Cartesian3.fromDegrees(site.lon, site.lat, 0);
  const refEnu = Cesium.Transforms.eastNorthUpToFixedFrame(refCenter, Cesium.Ellipsoid.WGS84);
  const invRefEnu = Cesium.Matrix4.inverseTransformation(refEnu, new Cesium.Matrix4());
  const localPt = new Cesium.Cartesian3();
  const worldPt = new Cesium.Cartesian3();
  const localN = new Cesium.Cartesian3();
  const worldN = new Cesium.Cartesian3();
  const eps = 1.2;

  for (let j = 0; j <= CELLS; j++) {
    for (let i = 0; i <= CELLS; i++) {
      const k = j * (CELLS + 1) + i;
      const dx = (i / CELLS - 0.5) * HALF * 2;
      const dy = (j / CELLS - 0.5) * HALF * 2;
      const dz = fallbackSeabedOffset(dx, dy);
      // 中心差分计算 3D 沙丘真实法线，再旋到站点 ECEF 坐标系以兼容 Cesium 2D 投影与 3D 矩阵变换。
      const dhx = (fallbackSeabedOffset(dx + eps, dy) - fallbackSeabedOffset(dx - eps, dy)) / (2 * eps);
      const dhy = (fallbackSeabedOffset(dx, dy + eps) - fallbackSeabedOffset(dx, dy - eps)) / (2 * eps);
      Cesium.Cartesian3.normalize(Cesium.Cartesian3.fromElements(-dhx, -dhy, 1, localN), localN);
      Cesium.Matrix4.multiplyByPointAsVector(refEnu, localN, worldN);
      Cesium.Cartesian3.normalize(worldN, worldN);

      Cesium.Cartesian3.fromElements(dx, dy, dz, localPt);
      Cesium.Matrix4.multiplyByPoint(refEnu, localPt, worldPt);
      positions.set([worldPt.x, worldPt.y, worldPt.z], k * 3);
      normals.set([worldN.x, worldN.y, worldN.z], k * 3);
      st.set([i / CELLS, j / CELLS], k * 2);
    }
  }
  const indices = new Uint32Array(CELLS * CELLS * 6);
  let w = 0;
  for (let j = 0; j < CELLS; j++) {
    for (let i = 0; i < CELLS; i++) {
      const a = j * (CELLS + 1) + i;
      const b = a + 1;
      const c = a + CELLS + 1;
      const d = c + 1;
      indices.set([a, b, c, b, d, c], w);
      w += 6;
    }
  }
  const material = new Cesium.Material({
    fabric: {
      uniforms: { u_depthBelow: DEPTH, u_light: 1, u_sediment: 0.5 },
      source: FALLBACK_MATERIAL,
    },
    translucent: false,
  });
  const appearance = new Cesium.MaterialAppearance({
    material,
    vertexShaderSource: FALLBACK_VERTEX,
    materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
    // 禁用 Cesium 默认 faceForward：防止相机微仰/仰视时眼空间 normalEC.z<0 触发法线 180° 硬翻转导致海底大片发黑。
    faceForward: false,
    flat: false,
    translucent: false,
    renderState: { depthTest: { enabled: true }, depthMask: true, cull: { enabled: false } },
  });
  const prim = scene.primitives.add(new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({
      geometry: new Cesium.Geometry({
        attributes: {
          position: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.DOUBLE,
            componentsPerAttribute: 3,
            values: positions,
          }),
          normal: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.FLOAT,
            componentsPerAttribute: 3,
            values: normals,
          }),
          st: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.FLOAT,
            componentsPerAttribute: 2,
            values: st,
          }),
        } as Cesium.GeometryAttributes,
        indices,
        primitiveType: Cesium.PrimitiveType.TRIANGLES,
        boundingSphere: Cesium.BoundingSphere.fromVertices(positions),
      }),
    }),
    appearance,
    asynchronous: false,
    allowPicking: false,
    show: false,
  })) as Cesium.Primitive & { id?: string };
  prim.id = "uw-fallback-floor";

  const floorCenter = new Cesium.Cartesian3();
  const targetEnu = new Cesium.Matrix4();
  const matrix = new Cesium.Matrix4();
  let hasAnchor = false;
  let anchorLonRad = Cesium.Math.toRadians(site.lon);
  let anchorLatRad = Cesium.Math.toRadians(site.lat);
  let activeNow = false;
  let lastWz = 0;

  /** 滩面图元是否存在（存在即数据已就绪，与显隐无关）。 */
  function bathyLoaded(): boolean {
    const prims = scene.primitives;
    for (let i = 0; i < prims.length; i++) {
      const item = prims.get(i) as unknown as { id?: string };
      if (item.id === "bathy-terrain") return true;
    }
    return false;
  }

  /** 将任意经纬度相对当前锚点换算成局部 ENU 米制偏移，供精确防穿底碰撞采样。 */
  function localOffsetOf(lonDeg: number, latDeg: number): [number, number] {
    const latRad = Cesium.Math.toRadians(latDeg);
    const dLon = Cesium.Math.toRadians(lonDeg) - anchorLonRad;
    const dLat = latRad - anchorLatRad;
    const dx = dLon * 6378137 * Math.cos(anchorLatRad);
    const dy = dLat * 6378137;
    return [dx, dy];
  }

  const off = scene.preUpdate.addEventListener(() => {
    const camera = viewer.camera;
    const carto = camera.positionCartographic;
    const camH = carto.height;
    const wz = waterZ();
    lastWz = wz;
    const on = camH < wz - 0.15 && !bathyLoaded();
    activeNow = on;
    prim.show = on;
    if (!on) return;

    // 步进锁定锚定：首次入水或水平飞离当前锚点超过 65m 才重锚，水下自由漫游时沙丘与生态体纹丝不动。
    const dLonM = (carto.longitude - anchorLonRad) * 6378137 * Math.cos(carto.latitude);
    const dLatM = (carto.latitude - anchorLatRad) * 6378137;
    if (!hasAnchor || Math.hypot(dLonM, dLatM) > 65) {
      anchorLonRad = carto.longitude;
      anchorLatRad = carto.latitude;
      hasAnchor = true;
    }

    Cesium.Cartesian3.fromRadians(anchorLonRad, anchorLatRad, wz - DEPTH, Cesium.Ellipsoid.WGS84, floorCenter);
    Cesium.Transforms.eastNorthUpToFixedFrame(floorCenter, Cesium.Ellipsoid.WGS84, targetEnu);
    Cesium.Matrix4.multiplyTransformation(targetEnu, invRefEnu, matrix);
    prim.modelMatrix = matrix;
  });

  return {
    /** 返回临时 3D 沙丘海底在指定经纬度（或基准处）的高程（米）；真滩面已加载让位时返回 null。 */
    floorZ(lon?: number, lat?: number): number | null {
      if (bathyLoaded()) return null;
      if (lon !== undefined && lat !== undefined && hasAnchor) {
        const [dx, dy] = localOffsetOf(lon, lat);
        return waterZ() - DEPTH + fallbackSeabedOffset(dx, dy);
      }
      return waterZ() - DEPTH;
    },
    /** 读取当前 3D 兜底海底锚点，供本土水草与近海鱼群严格对齐世界坐标。 */
    getAnchor(): FallbackFloorAnchor {
      return {
        lon: Cesium.Math.toDegrees(anchorLonRad),
        lat: Cesium.Math.toDegrees(anchorLatRad),
        waterZ: lastWz,
        active: activeNow,
      };
    },
    /** 切换水下兜底地质类型：0 = 海边细白砂，0.5 = 默认混合砂，1 = 崇明泥沙质淤泥。 */
    setSediment(mudMix: number) {
      material.uniforms.u_sediment = Cesium.Math.clamp(mudMix, 0, 1);
    },
    /** 卸载临时砂底图元与每帧同步监听。 */
    dispose() {
      off();
      scene.primitives.remove(prim);
      material.destroy();
    },
  };
}
