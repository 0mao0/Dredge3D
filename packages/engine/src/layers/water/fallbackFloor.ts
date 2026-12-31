import * as Cesium from "cesium";
import { SAND_GLSL } from "../../core/sandGlsl";

/**
 * 临时砂底：滩面高程数据是异步加载的（首次约 10 秒），这段时间水下一片黑
 * ——用户实测「刚进去太黑」「有时候能看到滩、不总是」都是这个窗口（2026-11-17 定位）。
 *
 * 做法：相机周围垫一块 600m 见方的平面砂底（水面下 8m），滩面图元一出现就自动让位。
 * - 平面跟着相机走（modelMatrix 平移），所以任何水下机位都有地；
 * - 高度只跟水位走，不跟地形，故不会和真地形打架（真地形一来就隐藏）；
 * - 不透明、写深度：不会被半透明水面盖住（半透明草层踩过这坑）。
 */

const HALF = 300;      // 半边长（米）
const CELLS = 24;
/** 兜底深度：水面下 8m（船位 9.7m / 地形档 10.9m 的折中）。 */
export const FALLBACK_FLOOR_DEPTH = 8;
const DEPTH = FALLBACK_FLOOR_DEPTH;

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
czm_material czm_getMaterial(czm_materialInput input0) {
  czm_material m = czm_getDefaultMaterial(input0);
  // 与真滩面同一份砂色（core/sandGlsl.ts），对齐水下通透亮度
  vec2 p = input0.st * 600.0;
  vec3 alb = uwBedSediment(p, u_depthBelow) * vec3(0.78, 0.95, 1.02) * 1.15;
  m.diffuse = alb * u_light;
  m.specular = 0.0;
  m.alpha = 1.0;
  return m;
}
`;

/** 建临时砂底；返回 dispose。滩面图元就绪后自动隐藏。 */
export function createFallbackFloor(
  viewer: Cesium.Viewer,
  waterZ: () => number,
  site: { lon: number; lat: number },
) {
  const scene = viewer.scene;
  const positions = new Float64Array((CELLS + 1) * (CELLS + 1) * 3);
  const normals = new Float32Array((CELLS + 1) * (CELLS + 1) * 3);
  const st = new Float32Array((CELLS + 1) * (CELLS + 1) * 2);
  const p = new Cesium.Cartesian3();
  const up = new Cesium.Cartesian3();
  for (let j = 0; j <= CELLS; j++) {
    for (let i = 0; i <= CELLS; i++) {
      const k = j * (CELLS + 1) + i;
      const dx = (i / CELLS - 0.5) * HALF * 2;
      const dz = (j / CELLS - 0.5) * HALF * 2;
      Cesium.Cartesian3.fromDegrees(
        site.lon + dx / (111320 * Math.cos(Cesium.Math.toRadians(site.lat))),
        site.lat + dz / 111320,
        0,
        Cesium.Ellipsoid.WGS84,
        p,
      );
      Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(p, up);
      positions.set([p.x, p.y, p.z], k * 3);
      normals.set([up.x, up.y, up.z], k * 3);
      st.set([i / CELLS, j / CELLS], k * 2);
    }
  }
  const indices = new Uint32Array(CELLS * CELLS * 6);
  let w = 0;
  for (let j = 0; j < CELLS; j++) {
    for (let i = 0; i < CELLS; i++) {
      const a = j * (CELLS + 1) + i, b = a + 1, c = a + CELLS + 1, d = c + 1;
      indices.set([a, b, c, b, d, c], w);
      w += 6;
    }
  }
  const material = new Cesium.Material({
    fabric: {
      uniforms: { u_depthBelow: DEPTH, u_light: 1 },
      source: FALLBACK_MATERIAL,
    },
    translucent: false,
  });
  const appearance = new Cesium.MaterialAppearance({
    material,
    vertexShaderSource: FALLBACK_VERTEX,
    materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
    flat: true,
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
  // 便于验收/调试定位（scene.primitives 里按 id 找）
  prim.id = "uw-fallback-floor";

  const ref = Cesium.Cartesian3.fromDegrees(site.lon, site.lat, 0);
  const tmp1 = new Cesium.Cartesian3();
  const tmp2 = new Cesium.Cartesian3();
  const tmpUp = new Cesium.Cartesian3();
  const matrix = new Cesium.Matrix4();

  /** 滩面图元是否存在（存在即数据已就绪，与显隐无关）。 */
  function bathyLoaded(): boolean {
    const prims = scene.primitives;
    for (let i = 0; i < prims.length; i++) {
      const item = prims.get(i) as unknown as { id?: string };
      if (item.id === "bathy-terrain") return true;
    }
    return false;
  }

  const off = scene.preUpdate.addEventListener(() => {
    const camera = viewer.camera;
    const camH = camera.positionCartographic.height;
    const wz = waterZ();
    const on = camH < wz - 0.3 && !bathyLoaded();
    prim.show = on;
    if (!on) return;
    // 平面跟着相机：水平贴机位、高度钉在水面下 DEPTH
    Cesium.Cartesian3.clone(camera.positionWC, tmp1);
    Cesium.Cartesian3.subtract(tmp1, ref, tmp1);
    Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(camera.positionWC, tmpUp);
    Cesium.Cartesian3.multiplyByScalar(tmpUp, wz - DEPTH - camH, tmp2);
    Cesium.Matrix4.fromTranslation(Cesium.Cartesian3.add(tmp1, tmp2, tmp1), matrix);
    prim.modelMatrix = matrix;
  });

  return {
    /** 返回临时砂底当前场景高程（米）；真滩面已加载让位时返回 null。 */
    floorZ(): number | null {
      return bathyLoaded() ? null : waterZ() - DEPTH;
    },
    /** 卸载临时砂底图元与每帧同步监听。 */
    dispose() {
      off();
      scene.primitives.remove(prim);
      material.destroy();
    },
  };
}
