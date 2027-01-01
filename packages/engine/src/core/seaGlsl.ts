/**
 * 海水的共享口径与 GLSL 公共块（core 层，允许被任何图层 import）。
 *
 * 设计（2026-11-01 调研结论 + 同日验收二改）：
 * - 真折射（渲染目标二次采样）在 Cesium 上不可行且核显扛不住；
 *   改用「水面层做菲涅尔+解析天空反射+白浪+粼星，水底各层在自己的材质里做
 *   Beer 吸收 + UV 折射偏折 + 水线泡沫」——水深由各自的热力纹理自带
 *   （砂面=alpha 通道烘焙真实高程，泥面=独立高程图），零跨层数据。
 * - 二改验收：一层波远看是平色板。升为 长涌220m/中波46m/短波13m 三层，
 *   远景保中波起伏（大海感靠地平线附近的起伏与碎光，不是靠细节）。
 * - 本模块只提供：水面开关的运行态 + 无状态 GLSL 字符串。
 *   图层各自把片段拼进自己的材质，uniform 值自备。
 * - GLSL 内注释一律 //：Cesium removeComments 遇单行 /** *\/ 会崩。
 */

import * as Cesium from "cesium";
import { tideState } from "./tide";

/**
 * 静基准水面高程（场景米，未乘垂直夸张）。实时水面 = SEA_LEVEL + 潮位 delta
 * （core/tide.ts，示范站真实潮表），GLSL 侧经 uniform u_seaZ 热读取（SEA_GLSL 声明）。
 * 水底“水深”一律 = u_seaZ - 自身真实高程。
 */
export const SEA_LEVEL = 0.0;

/**
 * 把 u_seaZ 接到实时潮位（每帧热读取，零重建）。
 * 1.146 的 fabric 只收可推断类型的初值（number→float），函数初值直接
 * DeveloperError；动态值须走 material._uniforms 函数表（渲染管线每帧调用，
 * 真 PBR 轮实证；fabric 内部把 u_seaZ 重命名为 u_seaZ_N，按前缀找回）。
 */
export function bindSeaZ(material: Cesium.Material): void {
  const table = (material as unknown as { _uniforms: Record<string, unknown> })._uniforms;
  const key = Object.keys(table).find((k) => k.startsWith("u_seaZ_"));
  if (key) table[key] = () => SEA_LEVEL + tideState.delta;
}

/** 水面开关的唯一事实源在 HydrologyService（2026-11-10 解耦轮）：
 *  水面层实现 ctx.hydrology，水底消费方订阅后读 hydrology.isOn()，只改自己材质的 u_seaOn。 */

/**
 * Gerstner 涌浪高度（真实米，全局平面米制坐标）＋ 补丁位移窗口。
 * 位移方（补丁 VS 乘夸张取视觉米）与浪高方（片元白沫阈值直接用真实米）
 * 共用这一份——浪峰白沫和真实浪形严格对齐。
 */
export const SEA_GERSTNER = /* glsl */ `
// 返回 vec3(浪高h, dh/dx, dh/dz)：真实米。位移方乘夸张，法线方乘夸张得视觉坡度。
vec3 seaGerstnerHN(vec2 p, float t) {
  float k1 = 6.2831853 / 220.0; float a1 = 0.5;
  float k2 = 6.2831853 / 150.0; float a2 = 0.30;
  float k3 = 6.2831853 / 100.0; float a3 = 0.18;
  vec2 d1 = vec2(0.891, 0.454); vec2 d2 = vec2(0.259, 0.966); vec2 d3 = vec2(0.996, -0.087);
  float h = 0.0;
  float gx = 0.0;
  float gz = 0.0;
  float c = k1 * dot(d1, p) - 0.53 * t;
  h += a1 * sin(c); gx += a1 * k1 * d1.x * cos(c); gz += a1 * k1 * d1.y * cos(c);
  c = k2 * dot(d2, p) - 0.68 * t;
  h += a2 * sin(c); gx += a2 * k2 * d2.x * cos(c); gz += a2 * k2 * d2.y * cos(c);
  c = k3 * dot(d3, p) - 0.84 * t;
  h += a3 * sin(c); gx += a3 * k3 * d3.x * cos(c); gz += a3 * k3 * d3.y * cos(c);
  return vec3(h, gx, gz);
}

float seaPatchWin(vec2 p, vec2 c, float size) {
  float r = max(abs((p.x - c.x) / size - 0.5), abs((p.y - c.y) / size - 0.5)) * 2.0;
  return 1.0 - smoothstep(0.62, 0.98, r);
}
`;

/**
 * 公共 GLSL。约定调用方自备 uniform：
 *   u_mPerSt   vec2  每单位 ST 对应的东西/南北米数（把 st 拉成米制平面）
 *   u_seaOn    float 水面层开关联动（水底材质用；0 时水下效果整体旁路）
 * 水面动画时钟用 czm_frameNumber（与 Cesium 自带 Water 材质同源做法）。
 */
export const SEA_GLSL = /* glsl */ `
// 实时水位 uniform：调用方 uniforms 里给 u_seaZ = SEA_LEVEL + tideState.delta（每帧函数读取）
uniform float u_seaZ;
#define SEA_Z u_seaZ
${SEA_GERSTNER}

float seaHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float seaNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = seaHash(i);
  float b = seaHash(i + vec2(1.0, 0.0));
  float c = seaHash(i + vec2(0.0, 1.0));
  float d = seaHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

// 波法线（切空间近似，两向值噪声直接当坡度，不做差分省一半采样）：
// 长涌 220m／中波 46m／短波 13m 三层；短波随距离淡出防摩尔纹，
// 中波远景保留五成幅度——地平线附近的起伏就是「大海感」本体。
vec3 seaWaveNormal(vec2 p, float t, float fade) {
  float n1 = seaNoise(p * 0.0045 + vec2(0.10, 0.06) * t);
  float n2 = seaNoise(p * 0.0215 + vec2(0.16, -0.11) * t);
  float n3 = seaNoise(p * 0.0780 + vec2(-0.23, 0.19) * t);
  float m2 = 0.55 + 0.45 * fade;
  float gx = (n1 - 0.5) + (n2 - 0.5) * 1.10 * m2 + (n3 - 0.5) * 0.60 * fade;
  float gy = (n1 - 0.5) + (n2 - 0.5) * 1.05 * m2 - (n3 - 0.5) * 0.60 * fade;
  return normalize(vec3(gx * 1.9, gy * 1.9, 1.0));
}

// 白浪沫带（Langmuir foam lace）：沿风向各向异性拉伸并叠加三频细节噪声，
// 雕出纤细拉丝泡沫带与多孔碎泡网纹，杜绝低频值噪声铺出 80 m 宽糊状大白饼。
float seaFoam(vec2 p, float t, float fade) {
  mat2 wf = mat2(0.8910, 0.4540, -0.4540, 0.8910);
  vec2 q = mod((wf * p) * vec2(0.42, 1.85), 2048.0);
  float streak = seaNoise(q * 0.048 + vec2(-0.18, 0.07) * t);
  float cluster = seaNoise(q * 0.175 + vec2(0.24, -0.14) * t);
  float lace = seaNoise(mod(p * 0.52 + vec2(-0.35, 0.22) * t, 2048.0));
  float band = smoothstep(0.56, 0.86, streak * 0.52 + cluster * 0.34 + lace * 0.14);
  float holes = smoothstep(0.28, 0.76, lace * 0.65 + cluster * 0.35);
  return band * holes * (0.35 + 0.65 * fade);
}

// 太阳粼星（sparkle）：2.5m 网格哈希、每格随机相位正弦尖峰，只对得准太阳方向的格子亮。
// 远景必须调用方按距离掐灭（亚像素会闪成噪点）。
float seaSparkle(vec2 p, float t, float sunAlign) {
  vec2 g = p * 0.4;
  vec2 cell = floor(g);
  vec2 f = fract(g) - 0.5;
  float h = seaHash(cell);
  float ph = fract(h * 7.13 + t * (0.35 + 0.5 * h));
  float tw = pow(max(sin(6.2831853 * ph), 0.0), 18.0);
  // 径向衰减切掉方格硬边——整格点亮会在水面铺出「小方块」（2026-11-01 验收）
  return tw * step(0.70, h) * sunAlign * smoothstep(0.25, 0.02, dot(f, f));
}

// 解析天空：天顶/地平双色插值 + 太阳圆盘与日华；随 czm_sunDirectionWC 联动时刻。
// upWC＝调用方传入的站点大地法线（区域尺度下等价天顶；材质上下文无 czm_cameraPositionWC）。
vec3 seaSkyColor(vec3 dirWC, vec3 upW) {
  vec3 sunW = czm_sunDirectionWC;
  float day = clamp(dot(sunW, upW) * 2.0 + 0.35, 0.0, 1.0);
  float up = clamp(dot(dirWC, upW), 0.0, 1.0);
  float sdot = max(dot(dirWC, sunW), 0.0);
  // 背向太阳时真实大气仍有多次散射的清澈浅蓝地平（与大气散射同调），
  // 避免远海混入暗灰泥色导致海天交界出现生硬灰带。
  vec3 zenith = mix(vec3(0.08, 0.13, 0.22), vec3(0.28, 0.54, 0.86), day);
  vec3 horizon = mix(vec3(0.62, 0.78, 0.94), vec3(0.92, 0.85, 0.74), pow(sdot, 0.75))
               * mix(0.22, 1.0, day);
  vec3 col = mix(horizon, zenith, pow(up, 0.6));
  col += pow(sdot, 350.0) * vec3(1.5, 1.2, 0.8) * day;
  col += pow(sdot, 6.0) * vec3(0.5, 0.35, 0.2) * day * 0.4;
  return col;
}

// 水下着色（水底材质在自己片段尾调用，depth＝该点水深米，<=0 原样返回）：
// Beer 吸收（越深越墨蓝）→ 日光焦散 → 0~2m 水线泡沫带。
// slope＝调用方算好的波法线.xy（同时喂给 UV 折射偏折，一份噪声两用）；
// 距离淡出：远景只留吸收，焦散停掉（省 ALU 且防高频闪烁）。
// 焦散移植自 Noniv/abyssal-garden（MIT）的 caus()：5 次迭代把采样坐标反复
// 推向自身，得到「亮线交叉」的锐利网络，再 pow(...,8) 提纯。
// 注意 uv 单位：这里直接当弧度用，调用方负责把米换算成「相位」。
// 若在内部再乘 2π 而外面传的是米×系数，坐标会远超一个周期→退化成白噪声平均，
// 输出恒定 ≈1.15，看不出任何网状（2026-11-16 实测踩过）。
float uwCaustic(vec2 uv, float t) {
  vec2 p = uv;
  vec2 i = p;
  float c = 0.0;
  for (int n = 1; n <= 5; n++) {
    float fn = float(n);
    float tt = t * (1.0 - 3.5 / fn);
    i = p + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
    float s = sin(i.x + tt);
    float k = cos(i.y + tt);
    c += abs(s * k) / (1.25 * sqrt(s * s + k * k) + 1e-4);
  }
  c = 1.17 - pow(c / 5.0, 1.4);
  return pow(abs(c), 8.0);
}

vec3 uwShade(vec3 c, float depth, vec2 p, vec2 slope, float t, float dist, float uw) {
  if (depth <= 0.0) return c;
  // 水上分支（uw = 0）保持原有热力图+浅滩吸收+水面焦散口径不变；
  // 水下分支（uw -> 1）交给后处理统一做物理 Beer-Lambert 吸收与高频世界空间焦散，
  // 这里仅保留轻度竖直日光深度衰减，避免双层灰暗染色和 40m 粗糙大光斑。
  float k = clamp(depth / 8.0, 0.0, 1.0);
  vec3 tint = mix(vec3(0.52, 0.74, 0.73), vec3(0.12, 0.40, 0.52), k);
  tint *= max(1.0, 0.55 / max(dot(tint, vec3(0.333)), 1e-3));
  float absorb = 1.0 - exp(-depth * 0.07);
  vec3 aboveOut = c * mix(vec3(1.0), tint * 1.7, absorb);
  aboveOut *= 1.0 - 0.10 * absorb;
  vec3 outcFloor = vec3(0.05, 0.15, 0.18);
  aboveOut = mix(outcFloor, aboveOut, step(0.11, dot(aboveOut, vec3(0.333))));
  float near = clamp(1.0 - dist / 12000.0, 0.0, 1.0);
  if (near > 0.01 && uw < 0.99) {
    vec2 cp = p * 0.35 + slope * 0.55;
    float tt = t * 0.35;
    vec2 o = vec2(0.02, 0.013);
    vec3 ca = vec3(uwCaustic(cp + o, tt), uwCaustic(cp, tt), uwCaustic(cp - o, tt));
    ca = min(ca * 1.2, vec3(3.0));
    float band = clamp(1.0 - depth * 0.033, 0.0, 1.0) * clamp(depth * 0.8, 0.0, 1.0);
    aboveOut += ca * vec3(0.18, 0.28, 0.26) * band * near;
  }
  float shoreBand = smoothstep(2.0, 0.6, depth) * smoothstep(-0.05, 0.25, depth);
  aboveOut = mix(aboveOut, vec3(0.82, 0.90, 0.93), shoreBand * 0.5);

  // 水下本底：日光穿透浅水照亮砂面，按真实水深做红光优先衰减，
  // 浅滩呈通透碧青亮砂（留足动态范围给后处理焦散），深坑自然过渡为清澈冷蓝青。
  vec3 sunAtten = exp(-vec3(0.165, 0.044, 0.025) * max(depth, 0.0));
  vec3 underOut = c * mix(vec3(0.16, 0.46, 0.56), vec3(0.92, 1.04, 0.98), sunAtten);
  underOut = max(underOut, vec3(0.03, 0.12, 0.18));
  return mix(aboveOut, underOut, uw);
}
`;
