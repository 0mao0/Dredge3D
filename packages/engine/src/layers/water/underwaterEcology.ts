import * as Cesium from "cesium";
import { FALLBACK_FLOOR_DEPTH, fallbackSeabedOffset, type FallbackFloorAnchor } from "./fallbackFloor";

/**
 * 水下本土近海生态子模块（仅挂于 WaterLayer 内部，不改任何外部图层或引擎契约）：
 * 1. 海三棱藨草 / 沉水草丛（1 Draw Call 合批）：扎根于 3D 起伏沙丘表面，顶点驱动水流暗涌摇曳，
 *    片元带根部接触 AO 与阳光穿透叶片的半透明翠绿次表层散射（SSS）；
 * 2. 天然近海浅滩礁石/卵石群（1 Draw Call 合批）：点缀于草丛根部与沙丘坡脚，建立前景暗部锚点；
 * 3. 上海近海常见鱼群（梭鱼/鲻鱼/近海银鱼，4 支群落共 4 Draw Calls）：流线型立体鱼身与分叉尾鳍，
 *    顶点驱动个体 S 型摆尾与队形呼吸，整群沿平滑 3D 环流穿梭于光柱与水草上空，背青腹银随光闪鳞。
 *
 * 性能红线：仅在相机入水时显示，水上视角 0 Draw Call；全部顶点存为站点表面 ECEF 以兼容 Cesium 2D/3D 投影。
 */

/** 确定性伪随机生成器（Mulberry32），保证每次运行水草、礁石与鱼群构图稳定可复现。 */
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 通用批量几何构建器：将局部 ENU 顶点变换至参考站点 ECEF，供运行时 targetENU * inv(refENU) 精确旋平。 */
interface MeshBuilder {
  positions: number[];
  normals: number[];
  sts: number[];
  colors: number[];
  indices: number[];
  addVertex(
    lx: number,
    ly: number,
    lz: number,
    nx: number,
    ny: number,
    nz: number,
    u: number,
    v: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): number;
  addTri(a: number, b: number, c: number): void;
  build(): Cesium.Geometry;
}

function createMeshBuilder(refEnu: Cesium.Matrix4): MeshBuilder {
  const positions: number[] = [];
  const normals: number[] = [];
  const sts: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const tmpP = new Cesium.Cartesian3();
  const worldP = new Cesium.Cartesian3();
  const tmpN = new Cesium.Cartesian3();
  const worldN = new Cesium.Cartesian3();
  let count = 0;

  return {
    positions,
    normals,
    sts,
    colors,
    indices,
    addVertex(lx, ly, lz, nx, ny, nz, u, v, r, g, b, a) {
      Cesium.Cartesian3.fromElements(lx, ly, lz, tmpP);
      Cesium.Matrix4.multiplyByPoint(refEnu, tmpP, worldP);
      positions.push(worldP.x, worldP.y, worldP.z);

      Cesium.Cartesian3.fromElements(nx, ny, nz, tmpN);
      Cesium.Matrix4.multiplyByPointAsVector(refEnu, tmpN, worldN);
      Cesium.Cartesian3.normalize(worldN, worldN);
      normals.push(worldN.x, worldN.y, worldN.z);

      sts.push(u, v);
      colors.push(
        Math.round(Cesium.Math.clamp(r, 0, 1) * 255),
        Math.round(Cesium.Math.clamp(g, 0, 1) * 255),
        Math.round(Cesium.Math.clamp(b, 0, 1) * 255),
        Math.round(Cesium.Math.clamp(a, 0, 1) * 255),
      );
      return count++;
    },
    addTri(a, b, c) {
      indices.push(a, b, c);
    },
    build() {
      const posArr = new Float64Array(positions);
      return new Cesium.Geometry({
        attributes: {
          position: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.DOUBLE,
            componentsPerAttribute: 3,
            values: posArr,
          }),
          normal: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.FLOAT,
            componentsPerAttribute: 3,
            values: new Float32Array(normals),
          }),
          st: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.FLOAT,
            componentsPerAttribute: 2,
            values: new Float32Array(sts),
          }),
          color: new Cesium.GeometryAttribute({
            componentDatatype: Cesium.ComponentDatatype.UNSIGNED_BYTE,
            componentsPerAttribute: 4,
            normalize: true,
            values: new Uint8Array(colors),
          }),
        } as Cesium.GeometryAttributes,
        indices: new Uint32Array(indices),
        primitiveType: Cesium.PrimitiveType.TRIANGLES,
        boundingSphere: Cesium.BoundingSphere.fromVertices(posArr),
      });
    },
  };
}

// ── 1. 海三棱藨草 / 沉水草丛 ─────────────────────────────────────────────────

const SEAGRASS_VERTEX = /* glsl */ `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec2 st;
in vec4 color;
in float batchId;
uniform float u_ecoTime;
uniform vec3 u_eastWC;
uniform vec3 u_northWC;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec2 v_st;
void main() {
  vec4 p = czm_translateRelativeToEye(position3DHigh, position3DLow);
  // 水流暗涌摇曳：根部（st.y = 0）纹丝不动，中上部按高度二次方柔和摆动，每簇带独立相位。
  float h = st.y;
  float bend = h * h;
  float phase = color.r * 6.2831853;
  float surge = sin(u_ecoTime * 1.15 + phase) * 0.24
              + sin(u_ecoTime * 2.10 + phase * 1.7 + h * 1.8) * 0.08;
  float crossSway = cos(u_ecoTime * 0.85 + phase * 1.3) * 0.11;
  float scale = 0.65 + color.b * 0.75;
  p.xyz += (u_eastWC * surge + u_northWC * crossSway) * bend * scale;
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_st = st;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
  czm_vertexLogDepth();
}
`;

const SEAGRASS_MATERIAL = /* glsl */ `
uniform float u_sediment;
czm_material czm_getMaterial(czm_materialInput input0) {
  czm_material m = czm_getDefaultMaterial(input0);
  vec3 nEC = normalize(input0.normalEC);
  if (!gl_FrontFacing) nEC = -nEC;
  vec3 viewEC = normalize(input0.positionToEyeEC);
  vec3 sunEC = normalize(czm_sunDirectionEC);
  float h = input0.st.y;
  float across = abs(input0.st.x - 0.5) * 2.0;

  // 自然海三棱藨草 / 沉水草色域：根部深橄榄褐绿 → 中段饱满翠绿/青绿 → 叶尖嫩黄绿
  // 按海域底质微调：崇明泥沙浑水偏暖橄榄藨草，清澈海砂偏鲜翠水草。
  float tintSeed = fract(sin(dot(floor(input0.st * 16.0), vec2(12.9898, 78.233))) * 43758.5453);
  vec3 rootCol = mix(vec3(0.08, 0.16, 0.09), vec3(0.14, 0.18, 0.09), u_sediment);
  vec3 midCol  = mix(vec3(0.17, 0.38, 0.18), vec3(0.26, 0.36, 0.16), u_sediment);
  vec3 tipCol  = mix(vec3(0.36, 0.56, 0.24), vec3(0.42, 0.48, 0.22), u_sediment);
  vec3 leafCol = mix(rootCol, midCol, smoothstep(0.05, 0.55, h));
  leafCol = mix(leafCol, tipCol, smoothstep(0.55, 1.0, h));
  // 叶片中肋微亮、边缘略透嫩绿
  leafCol *= 0.90 + 0.18 * (1.0 - across) + 0.08 * (tintSeed - 0.5);

  // 根部接触阴影 AO + 阳光直射漫反射 + 背光透绿次表层散射（SSS）
  float ao = mix(0.30, 1.0, smoothstep(0.0, 0.48, h));
  float ndl = max(dot(nEC, sunEC), 0.0);
  float backLit = pow(clamp(dot(viewEC, -sunEC), 0.0, 1.0), 2.5) * 0.65 + 0.35 * max(dot(-nEC, sunEC), 0.0);
  vec3 sss = vec3(0.32, 0.58, 0.18) * backLit * (0.35 + 0.65 * h) * (1.0 - 0.35 * u_sediment);
  vec3 amb = vec3(0.32, 0.48, 0.50) * (0.62 + 0.38 * h);
  vec3 direct = vec3(0.92, 0.90, 0.76) * ndl * 0.78;

  m.diffuse = vec3(0.0);
  m.emission = leafCol * (amb + direct) * ao + sss * ao * 0.48;
  m.specular = 0.0;
  m.alpha = 1.0;
  return m;
}
`;

/** 构建 340 簇成片高矮错落的本土海三棱藨草 / 沉水草丛合批几何（6 段柔美弯弧叶片，严格扎根于 3D 沙丘）。 */
function buildSeagrassGeometry(refEnu: Cesium.Matrix4): Cesium.Geometry {
  const rng = createRng(20260420);
  const mb = createMeshBuilder(refEnu);

  const clumpCount = 340;
  for (let c = 0; c < clumpCount; c++) {
    // 成片群落分布：先选群落斑块中心，再围绕斑块自然散落，形成真实滩涂草带而非孤立单撮
    const angle = rng() * Math.PI * 2;
    const radius = c < 110 ? 5.2 + rng() * 14.5 : 15.0 + rng() * 44.0;
    const cx = Math.cos(angle) * radius;
    const cy = Math.sin(angle) * radius;

    const clumpPhase = rng();
    const clumpTint = rng();
    const isShort = rng() < 0.36;
    const blades = isShort ? 8 + Math.floor(rng() * 5) : 11 + Math.floor(rng() * 6);

    for (let b = 0; b < blades; b++) {
      const bAng = (b / blades) * Math.PI * 2 + (rng() - 0.5) * 0.65;
      const spreadR = rng() * 0.58;
      const bx = cx + Math.cos(bAng) * spreadR;
      const by = cy + Math.sin(bAng) * spreadR;
      const bz = fallbackSeabedOffset(bx, by) - 0.08;

      const bladeH = isShort ? 0.48 + rng() * 0.68 : 0.95 + rng() * 1.35;
      const baseW = isShort ? 0.036 + rng() * 0.025 : 0.048 + rng() * 0.036;
      const lean = 0.28 + rng() * 0.62;
      const dirX = Math.cos(bAng);
      const dirY = Math.sin(bAng);
      const sideX = -dirY;
      const sideY = dirX;
      const segs = 6;

      let prevL = -1;
      let prevR = -1;
      for (let s = 0; s <= segs; s++) {
        const f = s / segs;
        // 6 段柔美自然弯弧：根部稳实、中段微弧、梢部自然垂展收尖
        const w = baseW * Math.pow(1.0 - f * 0.88, 0.85);
        const out = lean * bladeH * (f * f * 0.78);
        const px = bx + dirX * out;
        const py = by + dirY * out;
        const pz = bz + bladeH * f * (1.0 - 0.19 * f * f);

        const nx = dirX * 0.35;
        const ny = dirY * 0.35;
        const nz = 0.93;
        const iL = mb.addVertex(
          px - sideX * w, py - sideY * w, pz,
          nx, ny, nz,
          0.0, f,
          clumpPhase, clumpTint, Math.min(bladeH / 2.3, 1), 1,
        );
        const iR = mb.addVertex(
          px + sideX * w, py + sideY * w, pz,
          nx, ny, nz,
          1.0, f,
          clumpPhase, clumpTint, Math.min(bladeH / 2.3, 1), 1,
        );
        if (s > 0) {
          mb.addTri(prevL, prevR, iR);
          mb.addTri(prevL, iR, iL);
        }
        prevL = iL;
        prevR = iR;
      }
    }
  }
  return mb.build();
}

// ── 2. 近海天然礁石与卵石群 ──────────────────────────────────────────────────

const ROCK_VERTEX = /* glsl */ `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec2 st;
in vec4 color;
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

const ROCK_MATERIAL = /* glsl */ `
uniform float u_sediment;
float rockHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float rockNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(rockHash(i), rockHash(i + vec2(1.0, 0.0)), f.x),
             mix(rockHash(i + vec2(0.0, 1.0)), rockHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
czm_material czm_getMaterial(czm_materialInput input0) {
  czm_material m = czm_getDefaultMaterial(input0);
  vec3 nEC = normalize(input0.normalEC);
  vec3 sunEC = normalize(czm_sunDirectionEC);
  float ndl = max(dot(nEC, sunEC), 0.0);
  float topMask = clamp(input0.st.y, 0.0, 1.0);
  // 多频岩石斑驳肌理与海苔附着，消除单色光滑球块感
  float n1 = rockNoise(input0.st * vec2(14.0, 9.0));
  float n2 = rockNoise(input0.st * vec2(38.0, 26.0));
  float grain = n1 * 0.65 + n2 * 0.35;
  vec3 baseRock = mix(vec3(0.14, 0.18, 0.17), vec3(0.24, 0.22, 0.16), u_sediment);
  vec3 darkCrack = baseRock * 0.42;
  vec3 mossCoat = mix(vec3(0.22, 0.36, 0.22), vec3(0.36, 0.33, 0.20), u_sediment);
  vec3 alb = mix(darkCrack, baseRock, smoothstep(0.22, 0.78, grain));
  alb = mix(alb, mossCoat, smoothstep(0.46, 0.86, topMask) * smoothstep(0.32, 0.74, n1));
  float ao = mix(0.32, 1.0, smoothstep(0.0, 0.52, topMask));
  vec3 lit = alb * (vec3(0.34, 0.48, 0.54) * 0.72 + vec3(0.95, 0.90, 0.78) * ndl * 0.85) * ao;
  m.diffuse = vec3(0.0);
  m.emission = lit;
  m.specular = 0.0;
  m.alpha = 1.0;
  return m;
}
`;

/** 构建 64 块天然浅滩礁石/卵石合批几何（嵌入沙丘 35% 防悬空，强化近中景明暗层次）。 */
function buildRocksGeometry(refEnu: Cesium.Matrix4): Cesium.Geometry {
  const rng = createRng(991042);
  const mb = createMeshBuilder(refEnu);

  const rockCount = 64;
  const latSegs = 8;
  const lonSegs = 14;

  for (let r = 0; r < rockCount; r++) {
    const angle = rng() * Math.PI * 2;
    const dist = r < 22 ? 6.5 + rng() * 14.0 : 18.0 + rng() * 38.0;
    const rx = Math.cos(angle) * dist;
    const ry = Math.sin(angle) * dist;
    const radX = 0.45 + rng() * 1.15;
    const radY = radX * (0.72 + rng() * 0.48);
    const radZ = radX * (0.42 + rng() * 0.36);
    const rz = fallbackSeabedOffset(rx, ry) - radZ * 0.32;
    const rot = rng() * Math.PI * 2;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    const p1 = rng() * 6.28;
    const p2 = rng() * 6.28;

    const ringVerts: number[][] = [];
    for (let j = 0; j <= latSegs; j++) {
      const v = j / latSegs;
      const phi = (v - 0.5) * Math.PI;
      const cosP = Math.cos(phi);
      const sinP = Math.sin(phi);
      const row: number[] = [];
      for (let i = 0; i <= lonSegs; i++) {
        const u = i / lonSegs;
        const theta = u * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        // 有机多频岩块凹凸变形
        const lump =
          1.0 +
          0.18 * Math.sin(theta * 2.0 + p1) * cosP +
          0.12 * Math.cos(theta * 3.0 - phi * 2.0 + p2);
        const lx0 = cosP * cosT * radX * lump;
        const ly0 = cosP * sinT * radY * lump;
        const lz0 = sinP * radZ * lump;
        const lx = rx + lx0 * cosR - ly0 * sinR;
        const ly = ry + lx0 * sinR + ly0 * cosR;
        const lz = rz + lz0;
        const nx = (cosP * cosT) * cosR - (cosP * sinT) * sinR;
        const ny = (cosP * cosT) * sinR + (cosP * sinT) * cosR;
        const nz = sinP;
        row.push(mb.addVertex(lx, ly, lz, nx, ny, nz, u, v, 1, 1, 1, 1));
      }
      ringVerts.push(row);
    }
    for (let j = 0; j < latSegs; j++) {
      for (let i = 0; i < lonSegs; i++) {
        const a = ringVerts[j]![i]!;
        const b = ringVerts[j]![i + 1]!;
        const c = ringVerts[j + 1]![i]!;
        const d = ringVerts[j + 1]![i + 1]!;
        mb.addTri(a, b, d);
        mb.addTri(a, d, c);
      }
    }
  }
  return mb.build();
}

// ── 3. 上海近海常见鱼群（梭鱼 / 鲻鱼 / 近海银鱼）──────────────────────────────

const FISH_VERTEX = /* glsl */ `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec2 st;
in vec4 color;
in float batchId;
uniform float u_ecoTime;
uniform vec3 u_sideWC;
uniform vec3 u_upWC;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec2 v_st;
void main() {
  vec4 p = czm_translateRelativeToEye(position3DHigh, position3DLow);
  // st.x = 0（吻部）.. 1（分叉尾尖）：头部稳定、中后段及尾鳍做自然 S 型推进摆动
  float bodyPos = st.x;
  float phase = color.r * 6.2831853;
  float freq = 5.4 + color.g * 2.4;
  float tailAmp = bodyPos * bodyPos * 0.085;
  float wag = sin(u_ecoTime * freq - bodyPos * 4.2 + phase) * tailAmp;
  // 个体在鱼群内微幅上下呼吸起伏，打破刚体队列感
  float bob = sin(u_ecoTime * 1.35 + phase * 1.9) * (0.08 + color.b * 0.14);
  p.xyz += u_sideWC * wag + u_upWC * bob;
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_st = st;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
  czm_vertexLogDepth();
}
`;

const FISH_MATERIAL = /* glsl */ `
czm_material czm_getMaterial(czm_materialInput input0) {
  czm_material m = czm_getDefaultMaterial(input0);
  vec3 nEC = normalize(input0.normalEC);
  if (!gl_FrontFacing) nEC = -nEC;
  vec3 viewEC = normalize(input0.positionToEyeEC);
  vec3 sunEC = normalize(czm_sunDirectionEC);
  vec3 halfV = normalize(sunEC + viewEC);

  // 上海近海梭鱼 / 鲻鱼经典背青腹银配色：背部青灰蓝、侧腹洁净银白、尾鳍微透明深灰
  float dorsal = clamp(input0.st.y, 0.0, 1.0);
  float tailMask = smoothstep(0.76, 0.96, input0.st.x);
  vec3 bellyCol = vec3(0.78, 0.86, 0.90);
  vec3 backCol = vec3(0.14, 0.27, 0.34);
  vec3 fishCol = mix(bellyCol, backCol, smoothstep(0.32, 0.82, dorsal));
  fishCol = mix(fishCol, vec3(0.18, 0.26, 0.30), tailMask * 0.55);

  float ndl = max(dot(nEC, sunEC), 0.0);
  float rim = pow(1.0 - max(dot(nEC, viewEC), 0.0), 2.8);
  // 真实银鳞闪光：侧腹在迎太阳与微掠射角下泛出耀眼银白反光
  float glint = pow(max(dot(nEC, halfV), 0.0), 26.0) * (1.0 - dorsal * 0.65) * (1.0 - tailMask);

  vec3 amb = vec3(0.32, 0.48, 0.58) * (0.68 + 0.32 * dorsal);
  vec3 direct = vec3(0.92, 0.90, 0.84) * ndl * 0.85;
  vec3 col = fishCol * (amb + direct)
           + vec3(0.94, 0.99, 1.0) * glint * 1.05
           + vec3(0.30, 0.62, 0.76) * rim * 0.30;
  m.diffuse = vec3(0.0);
  m.emission = col;
  m.specular = 0.0;
  m.alpha = 1.0;
  return m;
}
`;

/** 向 MeshBuilder 添加一条流线型近海梭鱼/鲻鱼（+Y 为游向，±X 为左右体宽，+Z 为背脊）。 */
function appendMulletFish(
  mb: MeshBuilder,
  cx: number,
  cy: number,
  cz: number,
  len: number,
  phase: number,
  freqNorm: number,
  bobNorm: number,
): void {
  // 沿鱼身 7 档截面：[归一化身位 0=吻..1=尾柄, 半宽, 背高, 腹深]
  const profile: ReadonlyArray<[number, number, number, number]> = [
    [0.0, 0.006, 0.010, -0.010],
    [0.14, 0.048, 0.068, -0.056],
    [0.34, 0.062, 0.095, -0.078],
    [0.56, 0.050, 0.082, -0.066],
    [0.74, 0.026, 0.046, -0.038],
    [0.84, 0.012, 0.024, -0.022],
  ];
  const rings: number[][] = [];
  const segCount = 8;
  for (const [t, hw, top, bot] of profile) {
    // 鱼首在 +Y，鱼尾在 -Y；8 点饱满椭圆形截面，近看圆润自然绝无菱形棱角
    const y = cy + (0.45 - t) * len;
    const w = hw * len;
    const zMid = cz + (top + bot) * 0.5 * len;
    const zHalf = (top - bot) * 0.5 * len;
    const ring: number[] = [];
    for (let k = 0; k < segCount; k++) {
      const ang = (k / segCount) * Math.PI * 2;
      const sx = Math.sin(ang);
      const czCos = Math.cos(ang); // +1 顶部背脊，-1 腹部
      const px = cx + sx * w;
      const pz = zMid + czCos * zHalf;
      const dorsalV = 0.5 + 0.5 * czCos;
      ring.push(mb.addVertex(px, y, pz, sx, 0, czCos, t, dorsalV, phase, freqNorm, bobNorm, 1));
    }
    rings.push(ring);
  }
  for (let s = 0; s < rings.length - 1; s++) {
    const r0 = rings[s]!;
    const r1 = rings[s + 1]!;
    for (let k = 0; k < segCount; k++) {
      const kn = (k + 1) % segCount;
      mb.addTri(r0[k]!, r0[kn]!, r1[kn]!);
      mb.addTri(r0[k]!, r1[kn]!, r1[k]!);
    }
  }
  // 分叉剪刀尾鳍（上下双叶）
  const tailBaseY = cy + (0.45 - 0.82) * len;
  const tailTipY = cy + (0.45 - 1.02) * len;
  const tailNotchY = cy + (0.45 - 0.91) * len;
  const tb = mb.addVertex(cx, tailBaseY, cz, 1, 0, 0, 0.82, 0.5, phase, freqNorm, bobNorm, 1);
  const tUp = mb.addVertex(cx, tailTipY, cz + 0.125 * len, 1, 0, 0, 1.0, 0.88, phase, freqNorm, bobNorm, 1);
  const tMid = mb.addVertex(cx, tailNotchY, cz, 1, 0, 0, 0.91, 0.5, phase, freqNorm, bobNorm, 1);
  const tDn = mb.addVertex(cx, tailTipY, cz - 0.115 * len, 1, 0, 0, 1.0, 0.18, phase, freqNorm, bobNorm, 1);
  mb.addTri(tb, tUp, tMid);
  mb.addTri(tb, tMid, tDn);

  // 精致三角背鳍
  const d0 = mb.addVertex(cx, cy + (0.45 - 0.34) * len, cz + 0.092 * len, 1, 0, 0.2, 0.34, 0.92, phase, freqNorm, bobNorm, 1);
  const d1 = mb.addVertex(cx, cy + (0.45 - 0.52) * len, cz + 0.165 * len, 1, 0, 0.2, 0.52, 0.96, phase, freqNorm, bobNorm, 1);
  const d2 = mb.addVertex(cx, cy + (0.45 - 0.56) * len, cz + 0.078 * len, 1, 0, 0.2, 0.56, 0.88, phase, freqNorm, bobNorm, 1);
  mb.addTri(d0, d1, d2);
}

/** 构建单支近海银鳞鱼群的局部集群几何（45 条自然错落队形）。 */
function buildFishSchoolGeometry(refEnu: Cesium.Matrix4, count: number, seed: number): Cesium.Geometry {
  const rng = createRng(seed);
  const mb = createMeshBuilder(refEnu);
  for (let i = 0; i < count; i++) {
    // 梭形流线鱼群分布：前后略长、左右中等、上下自然分层
    const a = rng() * Math.PI * 2;
    const rad = Math.sqrt(rng());
    const fx = Math.cos(a) * rad * 2.4;
    const fy = (rng() - 0.5) * 6.2;
    const fz = (rng() - 0.5) * 1.7;
    const len = 0.25 + rng() * 0.17;
    appendMulletFish(mb, fx, fy, fz, len, rng(), rng(), rng());
  }
  return mb.build();
}

interface FishSchoolSpec {
  seed: number;
  count: number;
  /** 巡游椭圆/8字轨迹参数（局部 ENU 米，z 为相对水面下方深度） */
  centerX: number;
  centerY: number;
  radiusX: number;
  radiusY: number;
  depthBelowWater: number;
  speed: number;
  phase: number;
  figureEight: boolean;
}

const SCHOOL_SPECS: readonly FishSchoolSpec[] = [
  // 中景主鱼群：位于西南方向 14..26m 沙道光柱中穿梭（严格避开中心相机 8m 护栏区，永不贴脸穿帮）
  { seed: 3101, count: 52, centerX: -12, centerY: -16, radiusX: 6.5, radiusY: 7.5, depthBelowWater: 3.3, speed: 0.11, phase: 0.45, figureEight: true },
  // 左侧浅滩草丛上方穿梭鱼群
  { seed: 3102, count: 44, centerX: -20, centerY: -6, radiusX: 6.5, radiusY: 6.0, depthBelowWater: 4.1, speed: 0.095, phase: 2.1, figureEight: false },
  // 右前方高游层银鱼小群（更近水面光幕，银鳞闪光最明亮）
  { seed: 3103, count: 42, centerX: -5, centerY: -22, radiusX: 6.0, radiusY: 6.5, depthBelowWater: 2.5, speed: 0.125, phase: 4.2, figureEight: false },
  // 远中景巡游鱼群（隐约穿梭于深蓝雾霭增加空间纵深感）
  { seed: 3104, count: 48, centerX: -19, centerY: -26, radiusX: 8.5, radiusY: 8.0, depthBelowWater: 3.8, speed: 0.085, phase: 5.3, figureEight: true },
];

/**
 * 创建水下本土生态组件（海三棱藨草/沉水草丛 + 天然浅滩礁石 + 上海近海银鳞鱼群）。
 * 与 fallbackFloor 共享步进锁定锚点，确保水草、礁石严格贴合 3D 起伏沙丘零悬空，
 * 水上视角自动隐藏零 Draw Call，完全不改动现有外部图层与引擎框架。
 */
export function createUnderwaterEcology(
  viewer: Cesium.Viewer,
  getAnchor: () => FallbackFloorAnchor,
  site: { lon: number; lat: number },
) {
  const scene = viewer.scene;
  const refCenter = Cesium.Cartesian3.fromDegrees(site.lon, site.lat, 0);
  const refEnu = Cesium.Transforms.eastNorthUpToFixedFrame(refCenter, Cesium.Ellipsoid.WGS84);
  const invRefEnu = Cesium.Matrix4.inverseTransformation(refEnu, new Cesium.Matrix4());
  const t0 = performance.now();
  let ecoTime = 0;

  const col4 = new Cesium.Cartesian4();
  const extractAxis = (m: Cesium.Matrix4, idx: number): Cesium.Cartesian3 => {
    Cesium.Matrix4.getColumn(m, idx, col4);
    return Cesium.Cartesian3.normalize(new Cesium.Cartesian3(col4.x, col4.y, col4.z), new Cesium.Cartesian3());
  };
  // 顶点位于 refEnu 模型空间，位移轴直接取 refEnu 基向量，经 prim.modelMatrix 自动旋平至目标海域与鱼群实时游向。
  const refEastWC = extractAxis(refEnu, 0);
  const refNorthWC = extractAxis(refEnu, 1);
  const refUpWC = extractAxis(refEnu, 2);

  // 1. 海三棱藨草 / 沉水草丛
  const grassMat = new Cesium.Material({
    fabric: {
      uniforms: { u_sediment: 0.5 },
      source: SEAGRASS_MATERIAL,
    },
    translucent: false,
  });
  const grassApp = new Cesium.MaterialAppearance({
    material: grassMat,
    vertexShaderSource: SEAGRASS_VERTEX,
    materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
    faceForward: false,
    flat: false,
    translucent: false,
    renderState: { depthTest: { enabled: true }, depthMask: true, cull: { enabled: false } },
  });
  (grassApp as unknown as { uniforms: object }).uniforms = {
    get u_ecoTime() { return ecoTime; },
    u_eastWC: refEastWC,
    u_northWC: refNorthWC,
  };
  const grassPrim = scene.primitives.add(new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({ geometry: buildSeagrassGeometry(refEnu) }),
    appearance: grassApp,
    asynchronous: false,
    allowPicking: false,
    show: false,
  })) as Cesium.Primitive & { id?: string };
  grassPrim.id = "uw-seagrass";

  // 2. 近海天然礁石群
  const rockMat = new Cesium.Material({
    fabric: {
      uniforms: { u_sediment: 0.5 },
      source: ROCK_MATERIAL,
    },
    translucent: false,
  });
  const rockApp = new Cesium.MaterialAppearance({
    material: rockMat,
    vertexShaderSource: ROCK_VERTEX,
    materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
    faceForward: false,
    flat: false,
    translucent: false,
    renderState: { depthTest: { enabled: true }, depthMask: true, cull: { enabled: true } },
  });
  const rockPrim = scene.primitives.add(new Cesium.Primitive({
    geometryInstances: new Cesium.GeometryInstance({ geometry: buildRocksGeometry(refEnu) }),
    appearance: rockApp,
    asynchronous: false,
    allowPicking: false,
    show: false,
  })) as Cesium.Primitive & { id?: string };
  rockPrim.id = "uw-rocks";

  // 3. 上海近海银鳞鱼群（4 支自然巡游群落）
  interface SchoolRuntime {
    spec: FishSchoolSpec;
    prim: Cesium.Primitive;
    mat: Cesium.Material;
    modelMatrix: Cesium.Matrix4;
  }
  const schools: SchoolRuntime[] = SCHOOL_SPECS.map((spec, idx) => {
    const mat = new Cesium.Material({
      fabric: { uniforms: {}, source: FISH_MATERIAL },
      translucent: false,
    });
    const app = new Cesium.MaterialAppearance({
      material: mat,
      vertexShaderSource: FISH_VERTEX,
      materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
      faceForward: false,
      flat: false,
      translucent: false,
      renderState: { depthTest: { enabled: true }, depthMask: true, cull: { enabled: false } },
    });
    (app as unknown as { uniforms: object }).uniforms = {
      get u_ecoTime() { return ecoTime; },
      u_sideWC: refEastWC,
      u_upWC: refUpWC,
    };
    const prim = scene.primitives.add(new Cesium.Primitive({
      geometryInstances: new Cesium.GeometryInstance({
        geometry: buildFishSchoolGeometry(refEnu, spec.count, spec.seed),
      }),
      appearance: app,
      asynchronous: false,
      allowPicking: false,
      show: false,
    })) as Cesium.Primitive & { id?: string };
    prim.id = `uw-fish-${idx}`;
    return {
      spec,
      prim,
      mat,
      modelMatrix: new Cesium.Matrix4(),
    };
  });

  const floorCenter = new Cesium.Cartesian3();
  const targetEnu = new Cesium.Matrix4();
  const bedMatrix = new Cesium.Matrix4();
  const localTransform = new Cesium.Matrix4();
  const rotZ = new Cesium.Matrix3();
  const transVec = new Cesium.Cartesian3();
  const tmpSchoolEnu = new Cesium.Matrix4();

  const off = scene.preUpdate.addEventListener(() => {
    const anchor = getAnchor();
    const show = anchor.active;
    grassPrim.show = show;
    rockPrim.show = show;
    for (const s of schools) s.prim.show = show;
    if (!show) return;

    ecoTime = (performance.now() - t0) * 0.001;

    Cesium.Cartesian3.fromDegrees(
      anchor.lon,
      anchor.lat,
      anchor.waterZ - FALLBACK_FLOOR_DEPTH,
      Cesium.Ellipsoid.WGS84,
      floorCenter,
    );
    Cesium.Transforms.eastNorthUpToFixedFrame(floorCenter, Cesium.Ellipsoid.WGS84, targetEnu);
    Cesium.Matrix4.multiplyTransformation(targetEnu, invRefEnu, bedMatrix);
    grassPrim.modelMatrix = bedMatrix;
    rockPrim.modelMatrix = bedMatrix;

    // 逐群更新 3D 环流巡游矩阵（按速度切向自动对齐鱼群游向）
    for (const s of schools) {
      const sp = s.spec;
      const a = ecoTime * sp.speed + sp.phase;
      const x = sp.centerX + Math.cos(a) * sp.radiusX;
      const y = sp.centerY + (sp.figureEight ? Math.sin(2 * a) * sp.radiusY * 0.55 : Math.sin(a) * sp.radiusY);
      const vx = -Math.sin(a) * sp.radiusX;
      const vy = sp.figureEight ? 2 * Math.cos(2 * a) * sp.radiusY * 0.55 : Math.cos(a) * sp.radiusY;
      const z = FALLBACK_FLOOR_DEPTH - sp.depthBelowWater + Math.sin(a * 1.7 + sp.phase) * 0.45;

      // 局部几何中 +Y 为鱼头方向，绕 Z 旋转 yaw = atan2(-vx, vy) 使鱼头严格朝向速度切线
      const yaw = Math.atan2(-vx, vy);
      Cesium.Matrix3.fromRotationZ(yaw, rotZ);
      Cesium.Cartesian3.fromElements(x, y, z, transVec);
      Cesium.Matrix4.fromRotationTranslation(rotZ, transVec, localTransform);
      Cesium.Matrix4.multiplyTransformation(targetEnu, localTransform, tmpSchoolEnu);
      Cesium.Matrix4.multiplyTransformation(tmpSchoolEnu, invRefEnu, s.modelMatrix);
      s.prim.modelMatrix = s.modelMatrix;
    }
  });

  return {
    /** 同步底质泥沙混合度（0 = 海南清澈海砂，0.5 = 默认近海，1 = 崇明泥沙浑水）。 */
    setSediment(mudMix: number) {
      const clamped = Cesium.Math.clamp(mudMix, 0, 1);
      grassMat.uniforms.u_sediment = clamped;
      rockMat.uniforms.u_sediment = clamped;
    },
    /** 卸载水草、礁石、鱼群图元并释放全部材质与监听。 */
    dispose() {
      off();
      scene.primitives.remove(grassPrim);
      scene.primitives.remove(rockPrim);
      grassMat.destroy();
      rockMat.destroy();
      for (const s of schools) {
        scene.primitives.remove(s.prim);
        s.mat.destroy();
      }
    },
  };
}
