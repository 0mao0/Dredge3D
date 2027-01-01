import * as Cesium from "cesium";
import { computePhysicalSunLight } from "../../core/sunLighting";
import { GLSL_MATH } from "./glslCommon";
import { FAMILY_GLSL, SCATTER_GLSL } from "./families";
import type { CloudNoise } from "./noise";
import type { AtmosphereParams } from "./atmosphere";

export interface CloudParams {
  /** 全局云量 0..1，控制成云云胞数量 */
  coverage: number;
  /** 消光系数（1/m）：归一化密度每米的光学厚度，决定云的厚实感 */
  extinction: number;
  /** 云体色调映射前的独立曝光；不改变大气曝光 */
  exposure: number;
  /** 侵蚀细节强度 */
  detailStrength: number;
  /** 高空卷云层：0=关，1=满（同时作强度） */
  cirrus: number;
  /** 风向（度，从北顺时针）与风速 m/s */
  windBearing: number;
  windSpeed: number;
  /** 云胞尺度、云底海拔与低层云厚度（米） */
  cellSize: number;
  baseHeight: number;
  cloudThickness: number;
  /** 连续云形的水平、竖向与侵蚀噪声尺度（米） */
  noiseScale: number;
  verticalNoiseScale: number;
  detailScale: number;
  /** 域扭曲、密度阈值/过渡、云核门限/强度与高云量聚散 */
  warpStrength: number;
  densityThreshold: number;
  densitySoftness: number;
  coreThreshold: number;
  coreStrength: number;
  clusterStrength: number;
  /** 云际阴影 0..1：阴影图对云体直射项的压制强度（云与云之间的水平遮挡） */
  shadowSelf: number;
  /** 地面云影 0..1：把云柱光厚投到地面/水面的压暗强度；热力图读数敏感，默认轻档 */
  groundShadow: number;
  /** 天空云隙丁达尔光柱（耶稣光）强度 0..2：控制 3D 云影体光与屏幕空间径向云隙耀光 */
  tyndallStrength: number;
  /** 云影图 pass 总开关：0=关（stage 摘出链，帧时全额返还），1=开 */
  shadowMap: number;
  /** 云层区域半径（米，以站点为圆心） */
  regionRadius: number;
  /** 站点上空开天窗强度 0..1 与半径（米） */
  clearSite: number;
  clearRadius: number;
  /** 相机海拔超过该值开始淡出云层（米） */
  fadeStart: number;
  fadeEnd: number;
  /** 用户整体透明度；与图层开关独立 */
  globalAlpha: number;
  /** 主步进采样数 */
  steps: number;
  /** 渲染分辨率比例 */
  textureScale: number;
  /** 云族雕刻：0=auto（原路径，零回归），1..8=积云..云海（cloud-lab 族） */
  family: number;
  /** 雕刻强度 0..2：0 时族形变与细节全关，只剩原密度场 */
  sculpt: number;
  /** 指数间距光可见性步数（画质档驱动，不进面板）：0=回退固定 4 偏移 */
  cloudLightSteps: number;
  /** 调试视图：0=正常 1=平板命中 2=覆盖度 3=密度 */
  dbg?: number;
}

export const DEFAULT_CLOUDS: CloudParams = {
  coverage: 0.44,
  extinction: 0.0155,
  exposure: 1.06,
  detailStrength: 0.95,
  cirrus: 0,
  windBearing: 285,
  // 视觉漂移速度：云单体尺度以公里计，7.5 m/s 的真实海风要近三分钟才挪动一眼
  // 看得出的量，展示场景按加速时间轴取 60 m/s（约 17 秒走完 1 km）。
  windSpeed: 60,
  cellSize: 8200,
  baseHeight: 2400,
  cloudThickness: 3200,
  noiseScale: 16500,
  verticalNoiseScale: 4200,
  detailScale: 920,
  warpStrength: 0.85,
  densityThreshold: 0.62,
  densitySoftness: 0.24,
  coreThreshold: 0.6,
  coreStrength: 0.45,
  clusterStrength: 0.35,
  shadowSelf: 0.85,
  groundShadow: 0.24,
  tyndallStrength: 0.85,
  // 默认开启云影图：让海面与山体呈现自然移动云影，面板仍可一键关闭。
  shadowMap: 1,
  regionRadius: 68_000,
  clearSite: 0.25,
  clearRadius: 12_000,
  fadeStart: 320_000,
  fadeEnd: 1_400_000,
  globalAlpha: 1.0,
  steps: 96,
  textureScale: 0.62,
  // 云族默认 auto：雕刻零回归；family/sculpt 上面板后由用户开启
  family: 0,
  sculpt: 1,
  // build() 里恒被画质档覆盖，默认值只兜底非 skySystem 的调用方（环境图烘焙）
  cloudLightSteps: 8,
};

// 非主链（环境图烘焙）云 shader 的大气占位输入：与环境图 colorTexture 占位同色。
// 烘焙实例的大气 stage 输出无法按名绑定（不在同一 composite 里），退回 1×1 灰蓝。
const ATMO_FALLBACK_CANVAS = (() => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const g = canvas.getContext("2d")!;
  g.fillStyle = "#60788a";
  g.fillRect(0, 0, 1, 1);
  return canvas;
})();

/**
 * 云体形状共享 GLSL：主云 stage 与云影 pass 共用同一套密度场。
 * 阴影图与视线 raymarch 必须逐字同源，否则影子对不上云。
 */
const CLOUD_SHAPE_GLSL = /* glsl */ `
uniform sampler2D uBaseTex;
uniform sampler2D uDetailTex;
uniform sampler2D uWeatherTex;
uniform mat4 uEnuFromEcef;
uniform float uBaseRadius;
uniform float uTopRadius;
uniform float uCoverage;
uniform float uCellSize;
uniform float uCloudThickness;
uniform float uNoiseScale;
uniform float uVerticalNoiseScale;
uniform float uDetailScale;
uniform float uWarpStrength;
uniform float uDensityThreshold;
uniform float uDensitySoftness;
uniform float uCoreThreshold;
uniform float uCoreStrength;
uniform float uClusterStrength;
uniform float uExtinction;
uniform float uDetailStrength;
uniform float uCirrus;
uniform vec3 uWindOffset;
uniform vec3 uWindOffset2;
uniform vec2 uRegionHalf;
uniform float uClearSite;
uniform float uClearRadius;

${FAMILY_GLSL}

${SCATTER_GLSL}

// 交错梯度噪声：均匀性好过 hash12，半分辨率放大后不会留下椒盐颗粒
float dither2(vec2 p) {
  return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
}

vec2 cloudHash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

// 连续有机天气覆盖度：由二维天气纹理（随风缓慢平移）驱动自然聚散的晴空积云群，
// 彻底消除硬网格切边，保持大尺度云群与蓝天间隙并存（同时提供云隙供丁达尔光柱穿透）。
float cloudCoverage(vec3 p, out float type) {
  vec4 enu = uEnuFromEcef * vec4(p, 1.0);
  float dSite = length(enu.xy);
  if (uCoverage <= 0.0 || dSite >= uRegionHalf.y * 1.12) {
    type = 0.5;
    return 0.0;
  }

  // 使用 textureLod(..., 0.0) 采样周期天气图，彻底杜绝 fract 边界因屏幕导数跳变产生的竖直切缝
  vec2 rawUv = (enu.xy + uWindOffset.xy) / (2.0 * uRegionHalf) + 0.5;
  vec2 wx = textureLod(uWeatherTex, fract(rawUv), 0.0).rg;
  vec2 wx2 = textureLod(uWeatherTex, fract(rawUv * 2.0 + vec2(0.37, 0.61)), 0.0).rg;
  float macro = wx.r * 0.64 + wx2.r * 0.36;
  type = clamp(wx.g * 0.60 + wx2.g * 0.40, 0.0, 1.0);

  // 云量映射：0.44 默认值在天空呈现丰富蓬松积云与通透蓝天破口
  float lo = mix(0.76, 0.14, uCoverage);
  float hi = min(lo + mix(0.24, 0.34, uClusterStrength), 0.98);
  float coverage = smoothstep(lo, hi, macro);
  // 外缘衰减窗展宽（0.68→0.55 早起淡、1.04→1.10 晚归零，2026-12-05）：
  // 原窗收在 1.12H 硬返回 0，低仰角掠射远处可见一整圈环形云墙直边。
  coverage *= 1.0 - smoothstep(uRegionHalf.y * 0.55, uRegionHalf.y * 1.10, dSite);
  float cr = dSite / max(uClearRadius, 1.0);
  coverage *= 1.0 - uClearSite * 0.7 * exp(-cr * cr);
  return coverage;
}

// 低层积云占 [0, uCloudThickness]；可选卷云仍从 HI_BASE_M 开始。
// 单位：相对云底(uBaseRadius)的海拔（米）。
const float HI_BASE_M = 4800.0;

// 高空薄卷云：大尺度丝缕、半透。调用方走廉价着色（不算法向阴影）。
float cirrusDensity(vec3 p, float hFrac, float coverage, float lodK) {
  float band = saturate1(remap(hFrac, 0.0, 0.30, 0.0, 1.0)) *
               saturate1(remap(hFrac, 0.82, 1.0, 1.0, 0.0));
  if (band <= 0.0) return 0.0;
  float f = 1.0 / 16000.0; // 大尺度丝缕
  vec3 uvw = p * f + uWindOffset * f * 1.7; // 高空风更快
  float zJit = (dither2(gl_FragCoord.xy) - 0.5) / 64.0;
  uvw.z += zJit;
  float n = sample3DAtlas(uBaseTex, uvw, 8.0, 128.0).r;
  float hiCov = coverage * 0.75;
  float d = remap(n, 1.0 - hiCov, 1.0, 0.0, 1.0) * band;
  return saturate1(d) * 0.4; // 薄
}

struct CloudLobe {
  vec2 center;
  vec2 radius;
  float centerAlt;
  float height;
  float angle;
};

void cloudCellLobes(vec2 cell, float type, out CloudLobe a, out CloudLobe b, out CloudLobe c) {
  vec2 rA = cloudHash22(cell + vec2(17.17, 43.31));
  vec2 rB = cloudHash22(cell + vec2(3.11, 71.73));
  vec2 rC = cloudHash22(cell + vec2(91.37, 8.53));
  float typeHeight = mix(0.82, 1.18, type);

  a.center = vec2(mix(0.40, 0.60, rA.y), mix(0.40, 0.60, rB.x));
  a.radius = vec2(mix(0.18, 0.26, rB.y), mix(0.17, 0.25, rC.x));
  a.centerAlt = mix(480.0, 780.0, rC.y);
  a.height = mix(680.0, 900.0, rB.x) * typeHeight;

  b.center = a.center + vec2((rB.y - 0.5) * 0.24, (rC.x - 0.5) * 0.24);
  b.radius = a.radius * mix(0.62, 0.88, rC.y);
  b.centerAlt = mix(800.0, 1450.0, rA.y) * typeHeight;
  b.height = mix(900.0, 1200.0, rB.x) * typeHeight;

  c.center = a.center + vec2((0.5 - rB.y) * 0.22 + (rC.y - 0.5) * 0.08,
                             (0.5 - rC.x) * 0.22 + (rA.y - 0.5) * 0.08);
  c.radius = a.radius * mix(0.48, 0.72, rB.y);
  c.centerAlt = mix(780.0, 1380.0, rC.x) * typeHeight;
  c.height = mix(780.0, 1080.0, rB.x) * typeHeight;
  float turn = (rC.y - 0.5) * 3.14159265;
  a.angle = turn;
  b.angle = turn;
  c.angle = turn;
}

float cloudEllipsoid(CloudLobe lobe, vec2 cellUv, float alt) {
  vec2 d = cellUv - lobe.center;
  float cs = cos(lobe.angle);
  float sn = sin(lobe.angle);
  vec2 q = vec2(cs * d.x - sn * d.y, sn * d.x + cs * d.y) / lobe.radius;
  float z = (alt - lobe.centerAlt) / lobe.height;
  return 1.0 - dot(q, q) - z * z;
}

vec3 cloudEllipsoidNormal(CloudLobe lobe, vec2 cellUv, float alt) {
  vec2 d = cellUv - lobe.center;
  float cs = cos(lobe.angle);
  float sn = sin(lobe.angle);
  vec2 q = vec2(cs * d.x - sn * d.y, sn * d.x + cs * d.y) / lobe.radius;
  float z = (alt - lobe.centerAlt) / lobe.height;
  vec2 nxy = q / lobe.radius;
  nxy = vec2(cs * nxy.x + sn * nxy.y, -sn * nxy.x + cs * nxy.y);
  return normalize(vec3(nxy, z / lobe.height) + vec3(1e-5));
}

float cloudSmoothUnion(float a, float b) {
  float h = max(0.32 - abs(a - b), 0.0) / 0.32;
  return max(a, b) + h * h * 0.08;
}

// 低频域扭曲让整个云团产生不对称弯折，而非把多枚规则扁球直接暴露出来。
vec3 cloudDomainWarp(vec3 enu, float alt) {
  vec3 uvw = vec3((enu.xy + uWindOffset.xy) * (1.0 / 7800.0), alt * (1.0 / 2300.0) + 0.11);
  vec3 w = sample3DAtlas(uBaseTex, uvw, 8.0, 128.0).rgb - 0.5;
  return vec3(w.xy * 0.14, w.z * 620.0) * uWarpStrength;
}

// 经典积云高度包络：平坦凝结云底 + 饱满中腹 + 高低错落的隆起花椰菜云顶（消除扁平薄片感）
float cumulusHeightGradient(float hFrac, float type) {
  float flatBase = smoothstep(0.0, 0.13, hFrac);
  float topStart = mix(0.36, 0.56, type);
  float topEnd = mix(0.74, 0.98, type);
  float roundedTop = 1.0 - smoothstep(topStart, topEnd, hFrac);
  return flatBase * roundedTop;
}

// 覆盖率在跳过空域的阈值处必须连续，主云体和投影不能各裁出一道硬边。
float cloudEdgeWeight(float coverage) {
  return smoothstep(0.006, 0.20, coverage) * (0.55 + 0.45 * coverage);
}

// 快速低频云密度（供太阳方向自阴影步进使用）。
float cloudDensityFast(vec3 p, float hFrac, float coverage, float type) {
  if (coverage <= 0.006 || hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
  vec3 enu = (uEnuFromEcef * vec4(p, 1.0)).xyz;
  float alt = hFrac * uCloudThickness;
  vec3 uvw = vec3(
    (enu.xy + uWindOffset.xy) * (1.0 / uNoiseScale),
    alt * (1.0 / uVerticalNoiseScale) + 0.37
  );
  if (uFamily > 0.5) {
    // 快速路径只加族域扭曲（形变级自阴影对齐）：光 march 每像素最多 16 步，
    // 细节链（4 次侵蚀采样）留给主密度，避免光厚预算被雕刻吃光
    uvw += familyWarp(int(uFamily + 0.5) - 1, familyFrame(enu, hFrac)) * uSculpt;
  }
  vec4 base = sample3DAtlas(uBaseTex, uvw, 8.0, 128.0);
  float worleyFbm = base.g * 0.65 + base.b * 0.35;
  float billow = mix(base.r, worleyFbm, 0.34);
  float grad = cumulusHeightGradient(hFrac, type);
  // 随高度收束形成圆润积云圆顶，底宽顶圆
  float topTaper = smoothstep(0.32, 0.96, hFrac) * 0.22;
  float lo = clamp(uDensityThreshold - 0.18 * coverage + topTaper, 0.22, 0.88);
  float baseD = smoothstep(lo, min(lo + uDensitySoftness + 0.06, 0.99), billow) * grad;
  return baseD * cloudEdgeWeight(coverage);
}

// 完整三维积云密度场：Schneider/Nubis Perlin-Worley 主廓 + 平底蓬松高度包络 + 3D 细节侵蚀。
float cloudDensity(vec3 p, float hFrac, float coverage, float type, float lodK) {
  if (coverage <= 0.006 || hFrac <= 0.0 || hFrac >= 1.0) return 0.0;
  vec3 enu = (uEnuFromEcef * vec4(p, 1.0)).xyz;
  float alt = hFrac * uCloudThickness;
  vec3 warp = cloudDomainWarp(enu, alt);
  vec3 uvw = vec3(
    (enu.xy + uWindOffset.xy) * (1.0 / uNoiseScale) + warp.xy * 0.24,
    (alt + warp.z * 0.65) * (1.0 / uVerticalNoiseScale) + 0.37
  );
  float zJit = (dither2(gl_FragCoord.xy) - 0.5) / 64.0;
  uvw.z += zJit;
  if (uFamily > 0.5) {
    // 云族域扭曲：在基础采样坐标上弯折大形（卷云扫掠/荚状碗曲/砧外推/气旋旋扭）
    uvw += familyWarp(int(uFamily + 0.5) - 1, familyFrame(enu, hFrac)) * uSculpt;
  }
  // 主轮廓 base 走四片 Catmull-Rom（切片界一阶连续，去掠射千层糕边）；
  // warp/细节/卷云/光厚快速路径保持两片线性（全上 CR 实测 70→44 FPS，不可接受）。
  vec4 base = sample3DAtlasSmooth(uBaseTex, uvw, 8.0, 128.0);

  // Perlin-Worley 主体与中高频 Worley 团块融合，塑造圆润饱满的花椰菜云瓣
  float worleyFbm = base.g * 0.65 + base.b * 0.35;
  float billow = mix(base.r, worleyFbm, 0.36);

  float hWarp = clamp(hFrac + (base.g - 0.5) * 0.12, 0.0, 1.0);
  float grad = cumulusHeightGradient(hWarp, type);

  // 顶部略微收窄塑造积云圆穹顶，底部饱满平整
  float topTaper = smoothstep(0.32, 0.96, hWarp) * 0.22;
  float lo = clamp(uDensityThreshold - 0.18 * coverage + topTaper, 0.22, 0.88);
  float hi = min(lo + uDensitySoftness + 0.06, 0.99);
  // 云族雕刻（契约 3）：门限前带符号标量 t=(billow-lo)/softness 上雕，再回原门限。
  // family=0 时整段跳过，billow 原样过门限——零回归。
  if (uFamily > 0.5) {
    int kind = int(uFamily + 0.5) - 1;
    vec3 fp = familyFrame(enu, hFrac);
    vec4 m, a, b, c;
    famChain(fp, m, a, b, c);
    float soft = max(hi - lo, 1e-4);
    float t = (billow - lo) / soft;
    t += familyDetail(kind, fp, m, a, b, c) * uSculpt;
    if (kind == 7) t = min(t, familySeaCut(fp.y) * uSculpt);
    billow = lo + t * soft;
  }
  float baseD = smoothstep(lo, hi, billow) * grad;
  if (baseD <= 0.001) return 0.0;

  // 高频 3D 细节卷曲侵蚀：云底保留平整度，云顶与边缘雕刻出棉絮状蓬松柔边
  vec3 duvw = vec3(
    (enu.xy + uWindOffset2.xy) * (1.0 / uDetailScale),
    alt * (1.0 / (uDetailScale * 0.65)) + 0.19
  );
  duvw.z += zJit;
  vec3 det = sample3DAtlas(uDetailTex, duvw, 8.0, 32.0).rgb;
  float detFbm = dot(det, vec3(0.625, 0.25, 0.125));
  float erodeMask = mix(0.35, 1.0, smoothstep(0.05, 0.45, hFrac));
  float erodeAmt = (1.0 - detFbm) * 0.28 * uDetailStrength * erodeMask * lodK;
  float density = remap(baseD, erodeAmt, 1.0, 0.0, 1.0);

  // 云核柔和增厚，提升近景云团饱满体积感
  float coreBoost = smoothstep(uCoreThreshold, uCoreThreshold + 0.18, billow) * grad * uCoreStrength * 0.35;
  density = saturate1(density + coreBoost * density);
  return density * cloudEdgeWeight(coverage);
}

// 太阳方向光学厚度：uLightSteps>0 走指数间距可见性 march（cloud-lab bake.glsl Sunlight 移植，
// 步长 s0×1.304^i、光学厚度早停）；=0 回退固定 4 偏移（低画质档，帧时优先）。
// 4 步偏移版替代随机噪声法线，提供柔和的 3D 积云自阴影（亮白受光顶 + 清澈蓝灰云底）。
float cloudLightOpticalDepth(vec3 p, vec3 sunDir, float baseR, float thick) {
  int steps = int(uLightSteps + 0.5);
  float od = 0.0;
  if (steps > 0) {
    float s = 120.0; // 首步 120m：近场 0.5km 按细节频率解析（原文首步约 0.7 span）
    for (int k = 0; k < 16; k++) {
      if (k >= steps) break;
      vec3 lp = p + sunDir * s;
      float lAlt = length(lp) - baseR;
      if (lAlt > 0.0 && lAlt < thick) {
        float lType = 0.5;
        float lCov = cloudCoverage(lp, lType);
        if (lCov > 0.006) {
          float ld = cloudDensityFast(lp, lAlt / thick, lCov, lType);
          od += ld * s * uExtinction;
        }
      }
      // 早停：exp(-30)≈1e-13，等价原文 tau·extinction>85 的不透明语义
      if (od > 30.0) break;
      s *= 1.304;
    }
    return od;
  }
  const float OFFSETS[4] = float[4](180.0, 460.0, 960.0, 1850.0);
  const float WEIGHTS[4] = float[4](240.0, 380.0, 620.0, 1050.0);
  for (int k = 0; k < 4; k++) {
    vec3 lp = p + sunDir * OFFSETS[k];
    float lAlt = length(lp) - baseR;
    if (lAlt <= 0.0 || lAlt >= thick) continue;
    float lType = 0.5;
    float lCov = cloudCoverage(lp, lType);
    if (lCov > 0.006) {
      float ld = cloudDensityFast(lp, lAlt / thick, lCov, lType);
      od += ld * uExtinction * WEIGHTS[k];
    }
  }
  return od;
}
`;

const CLOUD_FS = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D uAtmoBuffer; // 大气阶段输出：主链里走链式 colorTexture 的替代保留
uniform sampler2D depthTexture;
in vec2 v_textureCoordinates;

uniform float uExposure;
uniform float uSteps;
uniform vec3 uSunColor;
uniform vec3 uAmbTop;
uniform vec3 uAmbBottom;
uniform vec3 uHazeColor;
uniform float uGlobalAlpha;
uniform float uFadeStart0;
uniform float uFadeEnd0;
uniform float uSiteRadius;
uniform float uDbg; // 0=正常 1=平板命中 2=覆盖度 3=密度 4=ENU坐标场
uniform float u_underwater;

// 云影图（dredge3d_cloud_shadow 按名绑定）：g 通道 = 太阳向整列光厚 / 6
uniform sampler2D uShadowTex;
uniform float uShadowEnabled;
uniform float uShadowExtent;
uniform float uShadowSelf;
// 时间累积的逐帧抖动相位（R2 序列）：把步进误差摊到时间上让历史平均掉
uniform vec2 uJitterSeed;

${GLSL_MATH}

${CLOUD_SHAPE_GLSL}

// 云影图查询：返回采样点上方云柱的太阳向光厚。未启用或出界回 0（无遮挡）。
// 阴影图基向量与阴影 pass 同式：从太阳方向现算，不需要 CPU 传帧级基向量。
float cloudShadowMap(vec3 enu, vec3 sunEnu) {
  if (uShadowEnabled < 0.5) return 0.0;
  vec3 st1 = normalize(cross(vec3(0.0, 0.0, 1.0), sunEnu));
  vec3 st2 = cross(sunEnu, st1);
  vec2 suv = vec2(dot(enu, st1), dot(enu, st2)) / uShadowExtent + 0.5;
  if (max(abs(suv.x - 0.5), abs(suv.y - 0.5)) > 0.495) return 0.0;
  return texture(uShadowTex, suv).g * 6.0;
}

void main() {
  vec2 uv = v_textureCoordinates;
  float depth = texture(depthTexture, uv).r;
  vec3 ro = czm_viewerPositionWC;
  vec3 rd = skyRayDir(uv);
  vec3 sun = czm_sunDirectionWC;
  // 该视线背景天空的辐亮度（大气阶段输出）：用作云的环境光与远处霞化，
  // 随晨昏/太阳方位自动染色。钳一下上限，避免太阳盘附近把云洗白。
  vec3 skyCol = min(texture(colorTexture, uv).rgb, vec3(2.0));

  float camR = length(ro);
  // 淡出按相机海拔算：地心距恒为 ~6371km，不能直接和阈值比较
  float camAlt = camR - uSiteRadius;
  float fadeK = 1.0 - saturate1((camAlt - uFadeStart0) / max(uFadeEnd0 - uFadeStart0, 1.0));
  // 相机贴近/进入云壳时整体淡出：中空机位（estuary 5200m）不入云糊屏，
  // 云底以下（sea 60m 掠射）云照常可见
  float baseAlt = uBaseRadius - uSiteRadius;
  float inK = 1.0 - saturate1((camAlt - (baseAlt - 900.0)) / 1400.0);
  // 相机没入水中：云从水下看不到（能看到的只有斯涅尔窗里的折射环境图），
  // 云 alpha 归零，避免后处理云盖掉水面底面的全反射镜面。
  float totalAlpha = uGlobalAlpha * fadeK * inK * (1.0 - u_underwater);

  float viewTr = 1.0;
  vec3 scatter = vec3(0.0);

  if (totalAlpha > 0.004) {
    vec2 tTop = raySphere(ro, rd, uTopRadius);
    vec2 tBase = raySphere(ro, rd, uBaseRadius);
    float t0;
    float t1;
    bool hit = true;
    if (camR < uBaseRadius) {
      if (tBase.y <= 0.0) hit = false;
      t0 = max(tBase.y, 0.0);
      t1 = tTop.y;
    } else if (camR < uTopRadius) {
      t0 = 0.0;
      t1 = tTop.y;
    } else {
      if (tTop.x <= 0.0) hit = false;
      t0 = tTop.x;
      t1 = tBase.y > 0.0 ? tBase.y : tTop.y;
    }

    if (hit && t1 > t0) {
      // 调试视图：定位云不可见的断点
      if (uDbg > 0.5 && uDbg < 1.5) {
        out_FragColor = vec4(1.0, 0.0, 1.0, 0.55);
        return;
      }
      vec3 dbgP = ro + rd * clamp((t0 + t1) * 0.5, 0.0, 90000.0);
      float dbgH = saturate1((length(dbgP) - uBaseRadius) / (uTopRadius - uBaseRadius));
      vec4 dbgEnu = uEnuFromEcef * vec4(dbgP, 1.0);
      float dbgSite = length(dbgEnu.xy);
      vec2 dbgWx = texture(uWeatherTex, dbgEnu.xy / (2.0 * uRegionHalf) + 0.5).rg;
      float dbgCov = remap(dbgWx.r, 1.0 - uCoverage, 1.0, 0.0, 1.0);
      dbgCov *= 1.0 - smoothstep(uRegionHalf.y * 0.55, uRegionHalf.y, dbgSite);
      if (uDbg > 1.5 && uDbg < 2.5) {
        out_FragColor = vec4(vec3(dbgCov), dbgCov > 0.006 ? 0.85 : 0.0);
        return;
      }
      if (uDbg > 2.5 && uDbg < 3.5) {
        float dbgD = cloudDensity(dbgP, dbgH, max(dbgCov, 0.01), dbgWx.g, 1.0);
        out_FragColor = vec4(vec3(dbgD), dbgD > 0.0 ? 0.85 : 0.0);
        return;
      }
      if (uDbg > 3.5) {
        // 模式4：ENU 坐标场；模式5：天气纹理原样；模式6：覆盖度公式分解
        if (uDbg > 4.5 && uDbg < 5.5) {
          vec4 raw = texture(uWeatherTex, v_textureCoordinates);
          out_FragColor = vec4(raw.rrr, 0.95);
        } else if (uDbg > 5.5) {
          // R=覆盖度x3 G=RegionHalf校验(应为1.0) B=Coverage(应为0.42)
          float g = 0.5 + uRegionHalf.x / 124000.0;
          out_FragColor = vec4(dbgCov * 3.0, g, uCoverage, 0.95);
        } else {
          out_FragColor = vec4(fract(dbgEnu.xy / 62000.0), 0.0, 0.9);
        }
        return;
      }

      // 场景几何裁剪：云不会盖住堤坝、地形
      if (depth < 0.999999) {
        t1 = min(t1, fragWorldDistance(depth));
      }
      t1 = min(t1, t0 + 95000.0);

      // 全弦长幂分布步进（2026-12-05 去切割）：原 min((t1−t0)/uSteps, 140) 的 140 m 硬顶，
      // 让低仰角长弦（40–70 km）只走 64×~140×2.0 ≈ 18 km 就出壳——远云在等距球面上
      // 被切出整齐直边刀口。改为 dt = 1.35·seg·prog^0.35（t=t0+span·pow(i/uSteps,1.35)
      // 的导数形式）：近密远疏、uSteps 步恰好走完整条弦，采样数与耗时预算不变。
      float span = max(t1 - t0, 1.0);
      float seg = span / max(uSteps, 1.0);
      // 抖动覆盖整整一个首步局部步长：只抖 45 m 时采样网格仍近似规则，掠射看云底会排成横条纹；
      // 满步长抖动把网格差异摊到每个像素，条纹变成细颗粒。幂分布起步长近小远大，
      // 故抖幅取 i=0 处的局部步长（accum 的同相假设按此维持）。
      float jAmp = seg * 1.35 * pow(1.0 / max(uSteps, 1.0), 0.35);
      // 时序：抖动种子混入视线方向。纯屏幕像素的抖动会“焊”在屏幕上，
      // 相机一动颗粒跟着屏幕游动(swimming)；叠加 rd 后图案随天空/云移动，
      // 同时保留 gl_FragCoord 的逐像素高频，继续打散步进网格。
      // 再叠加逐帧 R2 相位：误差从“空间固定的噪点”变成“时间随机的噪点”，
      // 时间累积若干帧后平均收敛。
      vec2 jitSeed = gl_FragCoord.xy + vec2(rd.x, rd.y) * 640.0 + uJitterSeed * 4096.0;
      float t = t0 + jAmp * dither2(jitSeed);
      float mu = dot(rd, sun);
      float phase = cloudPhase(mu);

      float prog = 0.0;
      bool inCloud = false;
      for (int i = 0; i < 96; i++) {
        if (float(i) >= uSteps || t > t1 || viewTr < 0.01) break;
        vec3 p = ro + rd * t;
        float rr = length(p);
        // 步长＝幂分布 t=t0+span·pow(f,1.35) 的导数 1.35·seg·f^0.35：
        // 近端自动细（f 小）、远端加宽，uSteps 步精确走完弦长，不再截出直边。
        prog = saturate1((t - t0) / span);
        float dt = seg * 1.35 * pow(max(prog, 1e-4), 0.35);
        float dLow = 0.0;
        float dHigh = 0.0;
        float hFrac = 0.0;
        float coverage = 0.0;
        float ctype = 0.5;
        float lodK = 1.0 - smoothstep(40000.0, 130000.0, t);

        if (rr > uBaseRadius && rr < uTopRadius) {
          float alt = rr - uBaseRadius;
          coverage = cloudCoverage(p, ctype);
          if (coverage > 0.006) {
            if (alt <= uCloudThickness) {
              hFrac = alt / uCloudThickness;
              dLow = cloudDensity(p, hFrac, coverage, ctype, lodK);
              // 刚从空域命中云体时回退半步并重采，消除远云迎面台阶
              if (dLow > 0.0 && !inCloud) {
                t = max(t0, t - dt * 0.45);
                p = ro + rd * t;
                rr = length(p);
                alt = rr - uBaseRadius;
                if (alt > 0.0 && alt <= uCloudThickness) {
                  hFrac = alt / uCloudThickness;
                  coverage = cloudCoverage(p, ctype);
                  dLow = cloudDensity(p, hFrac, coverage, ctype, lodK);
                }
              }
            } else if (alt >= HI_BASE_M && uCirrus > 0.001) {
              float shell = uTopRadius - uBaseRadius;
              hFrac = (alt - HI_BASE_M) / max(shell - HI_BASE_M, 1.0);
              dHigh = cirrusDensity(p, hFrac, coverage, lodK) * uCirrus;
            }
          }
        }
        inCloud = dLow > 0.0;

        if (dLow > 0.0) {
          // 云内随机步进防层状切面，结合 4 步太阳方向光学厚度积分 + 4 阶多次散射，
          // 呈现洁白明亮的向阳云顶、银边与清澈淡天蓝阴影底（彻底消除暗褐脏斑）。
          float jit = dither2(jitSeed * 1.71 + vec2(float(i) * 13.7, float(i) * 7.3));
          // 云内缩步＝幂步长 × 抖动（原 0.44·grow 语义：防层状切面，均值≈0.6×）
          dt *= 0.72 * (0.62 + 0.76 * jit);

          float lightOd = cloudLightOpticalDepth(p, sun, uBaseRadius, uCloudThickness);
          vec3 enuP = (uEnuFromEcef * vec4(p, 1.0)).xyz;
          vec3 sunEnu = normalize((uEnuFromEcef * vec4(sun, 0.0)).xyz);
          float odAbove = cloudShadowMap(enuP, sunEnu) * saturate1(1.0 - hFrac);
          float totalOd = lightOd + odAbove * uShadowSelf * 0.65;

          // 4 阶多次散射近似（Oz/Frostbite 能量守恒）：厚云核内部依旧透亮洁白，不再发黑发灰
          float ms = 0.0;
          float amp = 1.0;
          float att = 1.0;
          float phAmp = 1.0;
          for (int j = 0; j < 4; j++) {
            float phJ = mix(1.0, phase, phAmp);
            ms += amp * exp(-totalOd * att) * phJ;
            amp *= 0.54;
            att *= 0.36;
            phAmp *= 0.50;
          }
          // 柔和高度光照渐变：云顶接受更强直射，云底由下方海面与天光柔和照亮
          float heightSun = mix(0.68, 1.18, smoothstep(0.0, 0.72, hFrac));
          // 背阳肩降（cloud-lab trace.glsl）：背光面直射项按天空开度压低，
          // 向阳脊线留浮雕、宽蔽 pockets 收暗；openSky 以云上方光厚代理
          float openSky = exp(-1.6 * odAbove);
          vec3 sunL = uSunColor * ms * 0.44 * heightSun * cloudShoulder(mu, openSky);

          // 天空与海面环境补光：云底呈清透淡天蓝而非脏灰褐，顶部近纯白
          float skyAo = mix(0.76, 1.0, smoothstep(0.0, 0.55, hFrac));
          vec3 skyFill = mix(uAmbBottom, uAmbTop, smoothstep(0.0, 0.85, hFrac));
          vec3 amb = (skyFill + skyCol * 0.12) * skyAo;

          float stepT = exp(-dLow * uExtinction * dt);
          scatter += viewTr * (1.0 - stepT) * (sunL + amb);
          viewTr *= stepT;
        } else if (dHigh > 0.0) {
          // 可选高空卷云：薄冰晶，使用单次直射与环境光，不做云核法向计算
          float jit = dither2(jitSeed * 1.71 + vec2(float(i) * 13.7, float(i) * 7.3));
          dt *= 1.2 * (0.7 + 0.6 * jit); // 卷云薄，可用较大步长
          float stepT = exp(-dHigh * uExtinction * dt * 0.5);
          vec3 cSun = uSunColor * phase * 1.15;
          vec3 cAmb = mix(uAmbBottom, uAmbTop, hFrac) + skyCol * 0.12;
          scatter += viewTr * (1.0 - stepT) * (cSun + cAmb);
          viewTr *= stepT;
        }
        t += dt;
      }

      // 远处云霞化：颜色向地平线天光靠拢（系数过大整片云会被染成灰蓝）
      float cd = max((t0 + t1) * 0.5, 0.0);
      float hazeK = exp(-cd * 5.0e-6);
      // 远处霞化向背景天空靠拢（空中透视），比纯常数 uHazeColor 更贴合真实天光
      vec3 haze = mix(uHazeColor, skyCol, 0.5);
      scatter = mix(haze * (1.0 - viewTr), scatter, hazeK);
    }
  }

  float alpha = (1.0 - viewTr) * totalAlpha;
  // 与大气使用同一套色调映射，但云独立控制曝光，保留底部灰阶与边缘细节。
  out_FragColor = vec4(softFilmic(scatter * uExposure) * totalAlpha, alpha);
}
`;

/**
 * 云影 pass：把云的光学厚度（不是深度）渲到一张站点正交贴图上。
 * 从地面点沿太阳方向穿云壳积分密度，存整列光厚；云光照与地面投影都查它。
 * 这是不加主射线步进也能拿到水平长距遮挡的标准解（11-07 定过「不做逐采样
 * 阳光步进」的红线，阴影图正是绕开横带的替代路）。
 */
const SHADOW_FS = /* glsl */ `
in vec2 v_textureCoordinates;

uniform mat4 uEnuToEcef;
uniform float uShadowExtent;
uniform float uShadowSteps;

${GLSL_MATH}

${CLOUD_SHAPE_GLSL}

void main() {
  vec3 sunWC = czm_sunDirectionWC;
  vec3 sunEnu = (uEnuFromEcef * vec4(sunWC, 0.0)).xyz;
  // 暮光以下太阳贴地，穿壳弦长爆炸且光强趋零，整图清零（=无云影）
  if (sunEnu.z < 0.04 || uShadowSteps < 1.5) {
    out_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  sunEnu = normalize(sunEnu);
  // 太阳正交基：t1 水平垂直于太阳竖直面，t2 在竖直面内垂直于太阳
  vec3 st1 = normalize(cross(vec3(0.0, 0.0, 1.0), sunEnu));
  vec3 st2 = cross(sunEnu, st1);
  // 本纹素对应的太阳向列：站点 ENU 平面上的锚点
  vec2 xy = (v_textureCoordinates - 0.5) * uShadowExtent;
  vec3 p0 = (uEnuToEcef * vec4(xy.x * st1 + xy.y * st2, 1.0)).xyz;
  vec3 s = normalize((uEnuToEcef * vec4(sunEnu, 0.0)).xyz);
  // 地面点在底壳之内：raySphere 远根 = 沿太阳方向穿出底/顶壳的距离
  vec2 tb = raySphere(p0, s, uBaseRadius);
  vec2 tt = raySphere(p0, s, uTopRadius);
  if (tb.y <= 0.0 || tt.y <= 0.0) {
    out_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  float t0 = tb.y;
  // 低太阳角时弦长爆炸，截断以免步长粗到出噪（黄昏影变浅，可接受）
  float t1 = min(tt.y, t0 + 45000.0);
  float steps = clamp(uShadowSteps, 2.0, 16.0);
  float dt = (t1 - t0) / steps;
  float od = 0.0;
  float t = t0 + dt * 0.5;
  for (int i = 0; i < 16; i++) {
    if (float(i) >= steps || od > 6.0) break;
    vec3 p = p0 + s * t;
    float rr = length(p);
    float alt = rr - uBaseRadius;
    if (alt > 0.0 && alt < uCloudThickness) {
      float ctype;
      float coverage = cloudCoverage(p, ctype);
      if (coverage > 0.006) {
        float d = cloudDensity(p, alt / uCloudThickness, coverage, ctype, 1.0);
        od += d * uExtinction * dt;
      }
    }
    t += dt;
  }
  // 8 位通道：光厚 / 6 归一（exp(-6)≈0.0025 已全黑，再高没有视觉意义）
  out_FragColor = vec4(0.0, saturate1(od / 6.0), 0.0, 1.0);
}
`;

const COMPOSITE_FS = /* glsl */ `
uniform sampler2D uCloudBuffer; // 云缓冲（按名绑定）
uniform sampler2D uAtmoBuffer;  // 大气阶段输出（按名绑定）
uniform sampler2D uShadowTex;   // 云影图（按名绑定；烘图实例给占位纹理）
uniform sampler2D depthTexture; // Cesium 自动绑定的场景深度（全分辨率）
uniform mat4 uEnuFromEcef;
uniform float uShadowExtent;
uniform float uGroundShadow;
uniform float uAirCloudBase;
uniform float uAirOpacity;
uniform float uAirShadowMap;
uniform float uGroundFade;
uniform float uTyndallStrength;
uniform vec2 uShadowTexel;
uniform float u_underwater;
in vec2 v_textureCoordinates;

${GLSL_MATH}

// Interleaved Gradient Noise：打散体积步进与径向步进的分层条带。
float tyndallIgn(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// 双瓣 Mie 前向散射相位：兼顾迎光金辉扇面与正午/侧光斜射银白光束。
float tyndallPhase(float mu) {
  float g1 = 0.72;
  float g2 = 0.28;
  float p1 = (1.0 - g1 * g1) / pow(max(1.0 + g1 * g1 - 2.0 * g1 * mu, 0.04), 1.5);
  float p2 = (1.0 - g2 * g2) / pow(max(1.0 + g2 * g2 - 2.0 * g2 * mu, 0.04), 1.5);
  return clamp((p1 * 0.24 + p2 * 0.42) / 12.56637, 0.0, 2.2);
}

// 云影图手写双线性：按名绑定的输出纹理采样器过滤模式不受控，
// 330m 级纹素在最近邻采样下会出方块影，4 tap 直接保证平滑。
float shadowMapSmooth(vec2 suv, vec2 texel) {
  vec2 st = suv / texel - 0.5;
  vec2 base = floor(st) + 0.5;
  vec2 f = st - floor(st);
  float s00 = texture(uShadowTex, base * texel).g;
  float s10 = texture(uShadowTex, (base + vec2(1.0, 0.0)) * texel).g;
  float s01 = texture(uShadowTex, (base + vec2(0.0, 1.0)) * texel).g;
  float s11 = texture(uShadowTex, (base + vec2(1.0, 1.0)) * texel).g;
  return mix(mix(s00, s10, f.x), mix(s01, s11, f.x), f.y);
}

// 双机制天空丁达尔光柱（耶稣光）：
// 1) 世界空间 3D 云影体光（18 步 IGN 抖动）：依赖云影对比门控，仅在云隙穿梭时亮起，晴空零泛白；
// 2) 屏幕空间径向云隙耀光（16 步 IGN 抖动）：沿像素→太阳方向采样高分辨率云边空隙，雕出放射状光束。
vec3 computeTyndallRays(vec2 uv, vec3 rd, vec3 sunWC, vec3 sunEnu, float cloudFade) {
  float strength = max(uTyndallStrength, 0.0);
  float day = smoothstep(0.02, 0.14, sunEnu.z);
  vec3 eye = (uEnuFromEcef * vec4(czm_viewerPositionWC, 1.0)).xyz;
  float gap = uAirCloudBase - eye.z;
  if (strength < 0.005 || gap <= 0.0 || day * cloudFade * uAirOpacity < 0.001) return vec3(0.0);

  float mu = dot(rd, sunWC);
  float muPos = max(mu, 0.0);
  float sceneDistance = fragWorldDistance(texture(depthTexture, uv).r);
  float jit = tyndallIgn(gl_FragCoord.xy);
  // 太阳高度色温：晨昏呈暖金琥珀，正午呈清澈暖银白。
  vec3 tint = mix(vec3(1.0, 0.76, 0.48), vec3(1.0, 0.96, 0.88), smoothstep(0.05, 0.45, sunEnu.z));

  // ---- 机制 A：世界空间 3D 云影体积光柱（覆盖迎光、侧光与正午云底斜射光柱）----
  float volShaft = 0.0;
  if (uAirShadowMap > 0.5 && mu > -0.15) {
    vec3 ray = (uEnuFromEcef * vec4(rd, 0.0)).xyz;
    float cloudBaseDistance = ray.z > 0.002 ? gap / ray.z : 28000.0;
    float path = min(min(sceneDistance, cloudBaseDistance), 26000.0);
    if (path > 120.0) {
      vec3 across = normalize(vec3(-sunEnu.y, sunEnu.x + 1e-7, 0.0));
      vec3 vertical = cross(sunEnu, across);
      vec2 sideStep = vec2(max(uShadowTexel.x * 3.5, 0.008), 0.0);
      float litAcc = 0.0;
      float contrastAcc = 0.0;
      float prevT = 80.0;
      const int VOL_STEPS = 18;
      for (int i = 0; i < VOL_STEPS; i++) {
        float u0 = (float(i) + jit) / float(VOL_STEPS);
        // 温和二次分布：近中景密、远景疏，兼顾山海空域层次。
        float sampleDistance = mix(80.0, path, u0 * (0.45 + 0.55 * u0));
        float dt = max(sampleDistance - prevT, 1.0);
        prevT = sampleDistance;
        vec3 point = eye + ray * sampleDistance;
        vec2 suv = vec2(dot(point, across), dot(point, vertical)) / uShadowExtent + 0.5;
        if (any(greaterThan(abs(suv - 0.5), vec2(0.485)))) continue;
        float od = shadowMapSmooth(suv, uShadowTexel) * 6.0;
        float access = exp(-1.15 * od);
        // 检测光束左右两侧是否存在厚云阴影：只有夹在云影之间的明亮空气通道才发亮，万里晴空严格为 0。
        float odSideL = shadowMapSmooth(clamp(suv - sideStep, vec2(0.005), vec2(0.995)), uShadowTexel) * 6.0;
        float odSideR = shadowMapSmooth(clamp(suv + sideStep, vec2(0.005), vec2(0.995)), uShadowTexel) * 6.0;
        float nearbyCloud = 1.0 - exp(-0.95 * max(odSideL, odSideR));
        float altWeight = exp(-max(point.z, 0.0) / 3600.0);
        float w = exp(-sampleDistance / 13500.0) * (dt / 7500.0) * altWeight;
        litAcc += access * nearbyCloud * w;
        contrastAcc += (1.0 - access) * w;
      }
      // 有真实云影起伏（无论沿视线或横向夹缝）才允许出光柱。
      float cloudGate = smoothstep(0.010, 0.12, contrastAcc + litAcc * 0.70);
      float phase = tyndallPhase(mu);
      volShaft = litAcc * cloudGate * phase * 2.15;
    }
  }

  // ---- 机制 B：屏幕空间径向云隙透射耶稣光（真实累积遮挡：云核切出暗影扇、云缝迸发放射金光）----
  float radialShaft = 0.0;
  if (muPos > 0.14) {
    vec4 sunClip = czm_projection * vec4(czm_viewRotation * sunWC, 0.0);
    if (sunClip.w > 0.01) {
      vec2 sunUV = 0.5 + 0.5 * sunClip.xy / sunClip.w;
      vec2 toSun = sunUV - uv;
      float distSun = length(toSun);
      float sunOnFrame = 1.0 - smoothstep(0.95, 1.75, max(abs(sunUV.x - 0.5), abs(sunUV.y - 0.5)) * 2.0);
      if (sunOnFrame > 0.005 && distSun > 0.004) {
        vec2 rayDir2 = toSun / distSun;
        float marchLen = min(distSun, 0.85);
        float occRay = 0.0;
        float occLeft = 0.0;
        float occRight = 0.0;
        float skyFrac = 0.0;
        // 垂直于放射方向的微小侧偏，用于判断太阳周边是否存在云团对比（晴空侧偏也为 0 → 零泛白）。
        vec2 perpUV = vec2(-rayDir2.y, rayDir2.x) * 0.045;
        const int RAD_STEPS = 16;
        for (int i = 0; i < RAD_STEPS; i++) {
          float f = (float(i) + jit) / float(RAD_STEPS);
          vec2 suv = uv + rayDir2 * (marchLen * (0.04 + 0.90 * f));
          vec2 b = min(suv, 1.0 - suv);
          float inView = smoothstep(0.0, 0.025, min(b.x, b.y));
          if (inView <= 0.001) continue;
          vec2 cUV = clamp(suv, vec2(0.001), vec2(0.999));
          float clA = texture(uCloudBuffer, cUV).a;
          float sDist = fragWorldDistance(texture(depthTexture, cUV).r);
          // 前景地形/船体同样作为物理遮挡体截断光束。
          float solidBlock = 1.0 - smoothstep(2500.0, 22000.0, sDist);
          float wStep = (1.0 - 0.55 * f) * inView;
          occRay += max(clA, solidBlock) * wStep;
          occLeft += texture(uCloudBuffer, clamp(cUV + perpUV * (0.5 + 0.5 * f), vec2(0.001), vec2(0.999))).a * wStep;
          occRight += texture(uCloudBuffer, clamp(cUV - perpUV * (0.5 + 0.5 * f), vec2(0.001), vec2(0.999))).a * wStep;
          skyFrac += wStep;
        }
        float normW = max(skyFrac, 0.001);
        float rayDensity = occRay / normW;
        float sideDensity = max(occLeft, occRight) / normW;
        // 真实物理放射透射：沿线无厚云（rayDensity 小）→ 亮光束；遇厚云核（rayDensity 大）→ 深暗影扇！
        float shaftTrans = exp(-rayDensity * 3.8);
        // 仅当本束光旁边确实存在云团遮挡（或太阳周边被云切出缝隙）时显现放射耶稣光，纯晴空严格归零。
        float cloudNearby = smoothstep(0.06, 0.34, max(sideDensity, rayDensity * 0.65));
        float radialFade = exp(-distSun * 1.35) * smoothstep(0.015, 0.08, distSun);
        float fgGate = smoothstep(220.0, 3000.0, sceneDistance);
        float angFocus = pow(muPos, 1.8) * (0.35 + 0.65 * pow(muPos, 3.0));
        radialShaft = shaftTrans * cloudNearby * radialFade * angFocus * sunOnFrame * fgGate * 0.62;
      }
    }
  }

  float combined = (volShaft + radialShaft) * day * cloudFade * uAirOpacity * strength;
  // 温和软膝封顶，保留戏剧光感同时严防大面积死白过曝。
  combined = combined / (1.0 + combined * 0.65);
  return tint * combined;
}

void main() {
  vec4 atmo = texture(uAtmoBuffer, v_textureCoordinates);
  vec4 cl = texture(uCloudBuffer, v_textureCoordinates);
  // 相机没入水中：云阶段 rgb 会在合成里无条件加上（alpha 归零也拦不住），
  // 完全入水时整段让位，否则昏色云缓冲会糊掉水下底面的斯涅尔窗与全反射镜面。
  // 水面±0.5m 带内按因子让位（alpha 按 1−factor 压暗），免闪屏。
  if (u_underwater >= 0.999) {
    out_FragColor = atmo;
    return;
  }
  vec3 color = atmo.rgb;
  vec3 sunWC = normalize(czm_sunDirectionWC);
  vec3 sunEnu = normalize((uEnuFromEcef * vec4(sunWC, 0.0)).xyz);
  vec3 rd = skyRayDir(v_textureCoordinates);

  // 地面云影：从场景深度反解地面/水面点，查云影图的整列光厚后压暗。
  // 在云叠加之前压暗场景色——先压云再压地会把云本身二次变黑。
  if (uGroundShadow > 0.001 && uGroundFade > 0.003) {
    float depth = texture(depthTexture, v_textureCoordinates).r;
    float fragDist = fragWorldDistance(depth);
    if (fragDist < 2.0e7 && fragDist > 200.0) {
      float dayK = smoothstep(0.03, 0.15, sunEnu.z);
      if (dayK > 0.003) {
        vec3 p = czm_viewerPositionWC + rd * fragDist;
        vec3 e = (uEnuFromEcef * vec4(p, 1.0)).xyz;
        vec3 st1 = normalize(cross(vec3(0.0, 0.0, 1.0), sunEnu));
        vec3 st2 = cross(sunEnu, st1);
        vec2 suv = vec2(dot(e, st1), dot(e, st2)) / uShadowExtent + 0.5;
        if (max(abs(suv.x - 0.5), abs(suv.y - 0.5)) < 0.495) {
          float od = shadowMapSmooth(suv, uShadowTexel) * 6.0;
          // 远海掠射角下云影被透视压扁成黑灰油污条斑：距离淡出 + 带冷天光底色的柔和阴影。
          float shadowDistFade = 1.0 - smoothstep(3200.0, 12000.0, fragDist);
          float shadowAlpha = uGroundShadow * uGroundFade * dayK * shadowDistFade;
          vec3 shadowTint = mix(vec3(0.76, 0.84, 0.94), vec3(1.0), exp(-od * 0.85));
          color *= mix(vec3(1.0), shadowTint, shadowAlpha);
        }
      }
    }
  }

  // 带内平滑让位：云 alpha 按 1−因子压暗，水线不闪
  float cloudFade = 1.0 - u_underwater;
  vec3 outColor = color * (1.0 - cl.a * cloudFade) + cl.rgb * cloudFade;

  // 叠加云隙丁达尔光柱（采用柔和高光压缩，防过曝发白）
  vec3 tyndall = computeTyndallRays(v_textureCoordinates, rd, sunWC, sunEnu, cloudFade);
  outColor = outColor + tyndall * (1.0 - outColor * 0.55);

  out_FragColor = vec4(clamp(outColor, 0.0, 1.0), atmo.a);
}
`;

function densityUniforms(
  noise: CloudNoise,
  params: CloudParams,
  enuFromEcef: Cesium.Matrix4,
  siteRadius: number | (() => number),
  dynamics: CloudDynamics,
): Record<string, unknown> {
  const radius = typeof siteRadius === "function" ? siteRadius : () => siteRadius;
  return {
    uBaseTex: noise.base,
    uDetailTex: noise.detail,
    uWeatherTex: noise.weather,
    uEnuFromEcef: enuFromEcef,
    uBaseRadius: () => radius() + params.baseHeight,
    // 未开高空卷云时壳顶紧贴积云厚度，让全部步进集中在积云体内，大幅提升云边精细度
    uTopRadius: () => radius() + params.baseHeight + (params.cirrus > 0.001 ? Math.max(params.cloudThickness, 6700) : params.cloudThickness),
    uCoverage: () => params.coverage,
    uCellSize: () => params.cellSize,
    uCloudThickness: () => params.cloudThickness,
    uNoiseScale: () => params.noiseScale,
    uVerticalNoiseScale: () => params.verticalNoiseScale,
    uDetailScale: () => params.detailScale,
    uWarpStrength: () => params.warpStrength,
    uDensityThreshold: () => params.densityThreshold,
    uDensitySoftness: () => params.densitySoftness,
    uCoreThreshold: () => params.coreThreshold,
    uCoreStrength: () => params.coreStrength,
    uClusterStrength: () => params.clusterStrength,
    uExtinction: () => params.extinction,
    uDetailStrength: () => params.detailStrength,
    uCirrus: () => params.cirrus,
    uWindOffset: () => dynamics.windOffset(1.0),
    uWindOffset2: () => dynamics.windOffset(2.6),
    uRegionHalf: () => new Cesium.Cartesian2(params.regionRadius, params.regionRadius),
    uClearSite: () => params.clearSite,
    uClearRadius: () => params.clearRadius,
    uErosionTex: noise.erosion,
    uFamily: () => params.family,
    uSculpt: () => params.sculpt,
    uLightSteps: () => params.cloudLightSteps,
  };
}

export interface CloudShadowSetup {
  /** 阴影图沿太阳向的步进数 */
  steps: number;
  /** 阴影图相对屏幕的分辨率比例 */
  scale: number;
  /** 相机海拔淡出系数 0..1：云层高机位淡出时地面云影同步消失 */
  groundFade?: () => number;
  /** 阴影图纹素尺寸（1/宽, 1/高）：stage 不暴露输出纹理大小，由调用方按 textureScale×缓冲现算 */
  texel?: () => Cesium.Cartesian2;
}

export interface CloudStageOptions {
  isUnderwater?: () => number;
  /** 主链阴影 pass：传了才建 dredge3d_cloud_shadow 并按名绑定进云/合成 */
  shadow?: CloudShadowSetup;
  /** 阴影 pass 需要的 ENU→ECEF 变换（与 enuFromEcef 互逆） */
  enuToEcef?: Cesium.Matrix4;
  /** 环境图烘焙等非主链场景：大气输出不可按名绑定，给 1×1 占位画布 */
  atmoFallback?: () => unknown;
  /** 时间累积逐帧抖动相位（R2）；缺省用固定种子（烘图实例无时序目标） */
  jitterSeed?: () => Cesium.Cartesian2;
  /** 时间累积开启：合成改读累积纹理（未就绪时回退云阶段原样输出） */
  accumTexture?: () => unknown;
}

export function createCloudStages(
  noise: CloudNoise,
  params: CloudParams,
  enuFromEcef: Cesium.Matrix4,
  siteRadius: number | (() => number),
  dynamics: CloudDynamics,
  isUnderwater?: () => number,
  opts?: CloudStageOptions,
): { shadow: Cesium.PostProcessStage | null; cloud: Cesium.PostProcessStage; composite: Cesium.PostProcessStage } {
  const radius = typeof siteRadius === "function" ? siteRadius : () => siteRadius;
  // 三重门：主链传了 shadow setup、ENU 变换在、且总开关打开，才建阴影 pass。
  // 关＝stage 不进链（帧时全额返还），云/合成的查询走 uShadowEnabled=0 旁路。
  const shadowOn = !!opts?.shadow && !!opts.enuToEcef && params.shadowMap > 0.5;
  // 大气输出绑定：主链始终按名引用大气阶段（跨重建稳定、与阴影开关无关）；
  // 只有环境图烘焙实例不在同一 composite，才退回 1×1 灰蓝画布。
  const atmoBufferSource: unknown = opts?.atmoFallback ?? "dredge3d_atmosphere";
  const shadowBufferSource: unknown = shadowOn ? "dredge3d_cloud_shadow" : noise.weather;
  const shadowExtent = () => params.regionRadius * 2.3;

  const shadow = shadowOn
    ? new Cesium.PostProcessStage({
        name: "dredge3d_cloud_shadow",
        fragmentShader: SHADOW_FS,
        textureScale: opts!.shadow!.scale,
        uniforms: {
          ...densityUniforms(noise, params, enuFromEcef, siteRadius, dynamics),
          uEnuToEcef: opts!.enuToEcef!,
          uShadowExtent: shadowExtent,
          uShadowSteps: () => opts!.shadow!.steps,
        },
      })
    : null;

  const cloud = new Cesium.PostProcessStage({
    name: "dredge3d_clouds",
    fragmentShader: CLOUD_FS,
    textureScale: params.textureScale,
    uniforms: {
      ...densityUniforms(noise, params, enuFromEcef, siteRadius, dynamics),
      u_underwater: () => (isUnderwater?.() ?? 0.0),
      uAtmoBuffer: atmoBufferSource,
      uExposure: () => params.exposure,
      uSteps: () => params.steps,
      uSunColor: () => dynamics.sunColor,
      uAmbTop: () => dynamics.ambTop,
      uAmbBottom: () => dynamics.ambBottom,
      uHazeColor: () => dynamics.hazeColor,
      uGlobalAlpha: () => params.globalAlpha,
      uFadeStart0: () => params.fadeStart,
      uFadeEnd0: () => Math.max(params.fadeEnd, params.fadeStart + 1000),
      uSiteRadius: () => radius(),
      uDbg: () => params.dbg ?? 0,
      uShadowTex: shadowBufferSource,
      uShadowEnabled: () => (shadowOn ? 1.0 : 0.0),
      uShadowExtent: shadowExtent,
      uShadowSelf: () => params.shadowSelf,
      uJitterSeed: opts?.jitterSeed ?? (() => new Cesium.Cartesian2(0.37, 0.19)),
    },
  });

  const composite = new Cesium.PostProcessStage({
    name: "dredge3d_cloud_composite",
    fragmentShader: COMPOSITE_FS,
    sampleMode: Cesium.PostProcessStageSampleMode.LINEAR,
    uniforms: {
      // 时间累积开启时读累积纹理（乒乓），否则退回按名绑定云阶段原样输出
      uCloudBuffer: opts?.accumTexture ?? "dredge3d_clouds",
      uAtmoBuffer: atmoBufferSource,
      uShadowTex: shadowBufferSource,
      uEnuFromEcef: enuFromEcef,
      uShadowExtent: shadowExtent,
      uShadowTexel: () => opts?.shadow?.texel?.() ?? new Cesium.Cartesian2(1, 1024),
      // 总开关关闭时强制 0：地面投影整段跳过，不依赖用户记得调滑杆
      uGroundShadow: () => (shadowOn ? params.groundShadow : 0.0),
      uAirShadowMap: () => shadowOn ? 1.0 : 0.0,
      uAirCloudBase: () => params.baseHeight,
      uAirOpacity: () => params.globalAlpha,
      uGroundFade: () => opts?.shadow?.groundFade?.() ?? 0.0,
      uTyndallStrength: () => params.tyndallStrength,
      u_underwater: () => (isUnderwater?.() ?? 0.0),
    },
  });

  return { shadow, cloud, composite };
}

/** 每帧更新的动态量：风偏移与随太阳高度变化的配色。 */
export class CloudDynamics {
  private readonly t0 = performance.now();
  private readonly windDir: Cesium.Cartesian3;

  sunColor = new Cesium.Cartesian3(1, 1, 1);
  /** 未乘云曝光增益的归一化物理太阳色，供水面等模块共享。 */
  physicalSunColor = new Cesium.Cartesian3(1, 0.96, 0.88);
  ambTop = new Cesium.Cartesian3(1, 1, 1);
  ambBottom = new Cesium.Cartesian3(1, 1, 1);
  hazeColor = new Cesium.Cartesian3(1, 1, 1);

  constructor(
    private readonly params: CloudParams,
    private readonly sunDirWC: () => Cesium.Cartesian3,
    private readonly siteUp: Cesium.Cartesian3,
    private readonly atmosphere?: Pick<AtmosphereParams, "rayleighMul" | "rayleighBlue" | "mieMul" | "sunIntensity">,
  ) {
    const rad = ((params.windBearing + 90) * Math.PI) / 180; // ENU：x 东 y 北
    this.windDir = new Cesium.Cartesian3(Math.cos(rad), Math.sin(rad), 0);
  }

  setWindBearing(degrees: number): void {
    this.params.windBearing = degrees;
    const rad = ((degrees + 90) * Math.PI) / 180;
    this.windDir.x = Math.cos(rad);
    this.windDir.y = Math.sin(rad);
    this.windDir.z = 0;
  }

  windOffset(mul: number): Cesium.Cartesian3 {
    const seconds = ((performance.now() - this.t0) / 1000) % 1e7;
    const d = this.params.windSpeed * seconds * mul;
    return new Cesium.Cartesian3(
      this.windDir.x * d,
      this.windDir.y * d,
      this.windDir.z * d,
    );
  }

  /** 每帧调用：依据太阳高度角刷新云的受光配色（与大气/水面共享物理太阳色）。 */
  update(): void {
    const sun = this.sunDirWC();
    const sunUp = Cesium.Cartesian3.dot(sun, this.siteUp);
    const t = Cesium.Math.clamp((sunUp - 0.03) / 0.32, 0, 1);
    const light = computePhysicalSunLight(sunUp, this.atmosphere ?? {
      rayleighMul: 0.82,
      rayleighBlue: 22.8e-6,
      mieMul: 0.9,
      sunIntensity: 16.5,
    });
    const dayK = light.dayFactor;
    this.physicalSunColor = new Cesium.Cartesian3(light.sunColor[0], light.sunColor[1], light.sunColor[2]);
    // 云层曝光增益沿用原 2.35 量级，保持既有云亮度标定。
    this.sunColor = new Cesium.Cartesian3(
      light.sunColor[0] * 2.35 * dayK,
      light.sunColor[1] * 2.35 * dayK,
      light.sunColor[2] * 2.35 * dayK,
    );
    // 天空环境光按物理天光色相轻微染色，保持云顶冷白、云底通透。
    const amb = light.skyAmbient;
    const ambLum = Math.max(0.2126 * amb[0] + 0.7152 * amb[1] + 0.0722 * amb[2], 1e-4);
    const tint = (ch: number): number => 1 + (amb[ch] / ambLum - 1) * 0.35;
    const topBase = mix3([0.17, 0.19, 0.24], [1.02, 1.02, 1.03], t, 1.0);
    const bottomBase = mix3([0.12, 0.15, 0.20], [0.78, 0.82, 0.87], t, 1.0);
    const hazeBase = mix3([0.16, 0.20, 0.32], [0.76, 0.89, 0.99], t, 1.0);
    this.ambTop = new Cesium.Cartesian3(topBase.x * tint(0), topBase.y * tint(1), topBase.z * tint(2));
    this.ambBottom = new Cesium.Cartesian3(bottomBase.x * tint(0), bottomBase.y * tint(1), bottomBase.z * tint(2));
    this.hazeColor = new Cesium.Cartesian3(hazeBase.x * tint(0), hazeBase.y * tint(1), hazeBase.z * tint(2));
  }
}

function mix3(
  a: [number, number, number],
  b: [number, number, number],
  t: number,
  gain: number,
): Cesium.Cartesian3 {
  return new Cesium.Cartesian3(
    (a[0] + (b[0] - a[0]) * t) * gain,
    (a[1] + (b[1] - a[1]) * t) * gain,
    (a[2] + (b[2] - a[2]) * t) * gain,
  );
}
