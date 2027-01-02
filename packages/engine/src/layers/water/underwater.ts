import * as Cesium from "cesium";
import type { SkyEnvironmentSource } from "../../core/context";
import { debugHook, debugRelease } from "../../core/debug";
import { M_PER_DEG_LAT, metersPerDegLon } from "../../core/geo";
import { WATER_WAVE_GLSL } from "../../core/waterModel";
import { isUnderwaterStageActive } from "../../core/underwaterBlend";
import { updateUnderwaterState, getUnderwaterFactor, isUnderwater } from "../../core/underwaterState";
import { waterMeters, waterMetersPerDegLon } from "./mesh";
import { FFT_DISPLACE_GLSL, WATER_DETAIL_GLSL } from "./shaders";
import { attachCausticField } from "./causticField";
import { SAND_GLSL } from "../../core/sandGlsl";
import { followBackground } from "./stageOrder";

/**
 * 水下水平边界（作业带）：滩面热力图/堤/管线/两块草格的实际布设范围。
 * 水下漂出这个带就只剩雾与荒海底，钳回带内。
 * 水上不拦——卫星影像铺得远，水面以上自由飞是正常观感。
 */


/**
 * 物理级水下后处理着色器：
 * 1. 基于站点局部 ENU 坐标系重建像素世界坐标与视线方向，消除 ECEF 倾斜与大坐标浮点抖动；
 * 2. 真实 Beer-Lambert 波长选择性吸收（红光先衰、青绿次之、深海呈蔚蓝）与解析体积内散射；
 * 3. 多尺度波浪法线扰动的水面底面渲染：48.6° 临界角内折射实时天空/云层与太阳光晕（斯涅尔窗），
 *    临界角外呈现深海蔚蓝全内反射（TIR）起伏波纹，并按到水面距离融入深水；
 * 4. 沿折射太阳方向投影到海底的锐利双层色散焦散网格（结合屏幕导数重建海底法线）；
 * 5. 沿视线与太阳投影的体积阳光光柱（God Rays，兼顾仰视水面与平视海底）；
 * 6. 3D 视差微粒悬浮物（Marine Snow），具备深度遮挡与像素级锐利度；
 * 7. 逐像素波浪弯液面（Meniscus）分屏过渡，实现水上到水下的自然入水衔接；
 * 8. 破水瞬间镜头水膜与滑珠：斑块状折射薄膜＋稀疏大珠带下滑拖尾（仅露气侧）。
 */
export const UNDERWATER_SOURCE = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_skyEnv;
uniform float u_skyEnvOn;
uniform float u_time;
uniform float u_depth;      // 相机入水深度（米，非负）
uniform vec2 u_cameraWaterXY; // 相机在水面网格中的米坐标
uniform sampler2D u_reflectBed;
uniform vec4 u_bedRect; // 水面米坐标：西南角、覆盖宽高
uniform vec2 u_bedRange;
uniform float u_bedScale; // 0 = 当前没有可见的有效海床
uniform float u_lensDrops;  // 镜头水滴强度（0=关）：出水瞬间留在露气半球上的水珠+飞溅微滴
uniform float u_lineShift;  // 水线画面抬升偏移（米）：破水瞬间构图，正=水线在画面上移，0＝居中分屏
uniform float u_camRelZ;    // 相机相对实时水面高度（米：正=水上，负=水下）
uniform float u_murk;       // 内散射强度倍数
uniform float u_shafts;     // 体积光柱强度（0=关）
uniform float u_shadowActive;
uniform vec3 u_shadowEye;
uniform mat3 u_worldToShadow;
uniform float u_abs;        // 水体消光/能见度倍率
uniform float u_causticsAmt; // 海底焦散增益强度（0=关，1=demo 全量）
uniform sampler2D u_caustics; // 焦散光场（demo causticCode 光子溅射，17m 周期）
uniform float u_causticsOn;  // 1=光场纹理有效；0=无浮点缓冲/首帧前 → 焦散增益恒 1
uniform float u_exposure;   // 收尾曝光
uniform float u_snow;       // 悬浮颗粒强度（0=关）
uniform vec3 u_tint;        // 水体主色调
uniform float u_eta;        // 水→空折射率（默认 1.333＝物理 48.6° 斯涅尔窗；调小可撑大天窗开度）
uniform float u_surfaceRipple; // 浪底折射波纹强度倍率（默认 1.0）
uniform float u_skyGain;    // 斯涅尔窗内天空透射亮度倍率（默认 1.18）
uniform float u_tirContrast;   // 窗外全内反射液态波纹对比度（默认 1.0）
uniform float u_seaZ;       // 实时水面高程（场景米）
uniform float u_uwFactor;   // 全局水下平滑因子（0=水上，1=全入水）
uniform vec3 u_upWC;        // 站点局部天顶（ECEF）
uniform vec3 u_eastWC;      // 站点局部正东（ECEF）
uniform vec3 u_northWC;     // 站点局部正北（ECEF）
uniform vec3 u_origin;      // 站点 ECEF 原点（高程 0）
// —— 与水面网格同源的海浪场（2026-12-05）：同一张 FFT 法线纹理 + 同一个 waterSurface()。
uniform sampler2D u_nm;        // 网格 u_nm 的同一绑定对象（活谱或烘焙图，永不脱拍）
uniform float u_hasWave;       // 0＝拿不到水面（回退程序化波列）
uniform float u_fftOn;         // 1＝活谱；0＝烘焙图滚动（与网格 shaders.ts 同步）
uniform float u_normalTile;    // 法线平铺周期米（FFT_L=356 或烘焙 512）
uniform float u_waveTime;      // WaterClock.seconds：与网格同一个波场时钟
uniform float u_waveScale;     // 波高倍率（与网格同一参数）
uniform vec2 u_waveOrigin;     // 站点 ENU 原点的水面平面米坐标（p 帧＝waterMeters 平面）
uniform vec2 u_waveSxy;        // ENU 米→水面平面米的轴向比例
uniform vec2 u_waveFocus;      // 网格当前焦点（水面平面米），win 距离窗中心
in vec2 v_textureCoordinates;

// 光谱消光基底（1/米）：清澈水下高能见度口径（红光吸收快、蓝绿通透，彻底摆脱浑浊发灰雾感）；
// u_abs 为相对倍率（0.30＝清澈近海默认，崇明浑水 1.45 自动变浑黄），改滑条线性缩放不重标定。
const vec3 UW_K_EXT = vec3(0.115, 0.052, 0.036);
const vec3 UW_K_FOG = vec3(0.088, 0.032, 0.018);
const float UW_VEIL = 0.09;      // 克制均匀内散射底雾，保留清澈水体高通透度与电影级明暗对比
vec3 uwKExt() { return UW_K_EXT * (u_abs / 0.30) * 0.48; }
vec3 uwKFog() { return UW_K_FOG * (u_abs / 0.30); }

// 屏幕 UV -> 世界空间视线方向：使用近平面 z=-1.0 反投影（eye.w = +1/near 恒正），
// 彻底规避极小 near 与超大 far（如水下视角 near=0.1m, far=7.6e6m）在 z=+1.0 处的
// float32 灾难性相消（eye.w → 0 → NaN 导致全屏黑屏）。
vec3 uwRayDir(vec2 uv) {
  vec2 ndc = uv * 2.0 - 1.0;
  vec4 clip = vec4(ndc, -1.0, 1.0);
  vec4 eye = czm_inverseProjection * clip;
  return normalize(czm_inverseViewRotation * (eye.xyz / eye.w));
}

// 交错梯度噪声：高频采样抖动平滑，无明显颗粒斑块
float uwIgn(vec2 fragCoord) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(fragCoord, magic.xy)));
}

float uwHash2(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float uwHash3(vec3 p) {
  p = fract(p * 0.1031);
  p += dot(p, p.zyx + 31.32);
  return fract((p.x + p.y) * p.z);
}

float uwNoise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = uwHash2(i);
  float b = uwHash2(i + vec2(1.0, 0.0));
  float c = uwHash2(i + vec2(0.0, 1.0));
  float d = uwHash2(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// 解析梯度噪声：同时返回噪声值与解析偏导，供波浪细纹与云层使用
vec3 uwNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = uwHash2(i);
  float b = uwHash2(i + vec2(1.0, 0.0));
  float c = uwHash2(i + vec2(0.0, 1.0));
  float d = uwHash2(i + vec2(1.0, 1.0));
  float v = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  float dx = du.x * ((b - a) + (a - b - c + d) * u.y);
  float dy = du.y * ((c - a) + (a - b - c + d) * u.x);
  return vec3(v, dx, dy);
}

// 以无约束 uniform u_time 构造连续动态循环上界：运行时 u_time>=0 恒返回 n（画质 100% 不变），
// 但阻止 Windows ANGLE/D3D11/FXC 静态折叠常量并暴力 [unroll] 导致数秒主线程编译冻屏。
int uwDynCap(int n) {
  return min(n, n + min(int(u_time), 0));
}

float uwFbm2(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  int fbmN = uwDynCap(4);
  for (int i = 0; i < fbmN; i++) {
    s += a * uwNoise2(p);
    p = rot * p * 2.03 + vec2(13.7, 7.1);
    a *= 0.5;
  }
  return s;
}

// 场景主深度反解距离（米）：czm_windowToEyeCoordinates 内部直接处理 LOG_DEPTH 并返回齐次眼坐标，
// 不可预先调用 czm_reverseLogDepth，且必须防 eyeCoord.w=0 并除以 eyeCoord.w。
float uwSceneDistance(vec2 uv) {
  float raw = texture(depthTexture, uv).r;
  if (raw >= 0.999999) return 1.0e6;
  vec4 eyeCoord = czm_windowToEyeCoordinates(czm_viewport.xy + uv * czm_viewport.zw, raw);
  if (abs(eyeCoord.w) < 1e-12) return 1.0e6;
  return length(eyeCoord.xyz / eyeCoord.w);
}

${WATER_WAVE_GLSL}
${FFT_DISPLACE_GLSL}
${WATER_DETAIL_GLSL}

// 毛细/碎浪蕾丝：FFT 活谱波段只到 3.2m，0.2~0.9m 的液态碎边与三层域扭曲噪声
// 仍走程序化——同源与回退两条路共用这一段（旧 6 弦波的短波部分原样保留）。
// 返回 vec3(height, dH/dx, dH/dy)（ENU 米制），detailK<=0.02 时整段静默。
vec3 uwSurfaceRipple(vec2 p, float t, float detailK) {
  float h = 0.0;
  vec2 grad = vec2(0.0);
  if (detailK > 0.02) {
    // 短波与毛细碎浪：随距离衰减防锯齿，赋予斯涅尔窗临界角边缘丰富液态蕾丝质感
    vec2 d4 = vec2(-0.883, -0.469);
    float k4 = 6.2831853 / 0.86;
    float a4 = 0.0125 * detailK;
    float ph4 = dot(d4, p) * k4 - t * 5.20 + 0.8;
    h += a4 * sin(ph4);
    grad += a4 * k4 * d4 * cos(ph4);

    vec2 d5 = vec2(0.616, 0.788);
    float k5 = 6.2831853 / 0.42;
    float a5 = 0.0068 * detailK;
    float ph5 = dot(d5, p) * k5 - t * 6.90 + 2.1;
    h += a5 * sin(ph5);
    grad += a5 * k5 * d5 * cos(ph5);

    vec2 d6 = vec2(-0.240, 0.971);
    float k6 = 6.2831853 / 0.21;
    float a6 = 0.0036 * detailK * detailK;
    float ph6 = dot(d6, p) * k6 - t * 8.60 + 4.3;
    h += a6 * sin(ph6);
    grad += a6 * k6 * d6 * cos(ph6);

    // 三层域扭曲解析梯度噪声：打破规则波列，刻画图2边缘细碎液态岛屿
    vec3 r1 = uwNoise2D(p * 1.45 + vec2(t * 0.45, -t * 0.34));
    vec3 r2 = uwNoise2D(p * 3.60 + vec2(-t * 0.62, t * 0.52) + r1.yz * 0.48);
    vec3 r3 = uwNoise2D(p * 8.40 + vec2(t * 0.85, t * 0.72) + r2.yz * 0.35);
    h += ((r1.x - 0.5) * 0.032 + (r2.x - 0.5) * 0.015 + (r3.x - 0.5) * 0.006 * detailK) * detailK;
    grad += (r1.yz * 0.16 + r2.yz * 0.17 + r3.yz * 0.15 * detailK) * detailK;
  }
  return vec3(h, grad);
}

// 与水上水面网格对齐的舒展涌浪场：
// 1. 长涌（waterSurface + 主活谱 u_nm）与水上网格完全同相位、同高度位移；
// 2. 精简为单组柔和次级旋转谱（5.2×）与轻度单阶解析毛细波，避免过陡法线把 48.6° 斯涅尔窗
//    全部压入全内反射变成不透明镜面，同时也消除贴近水面时的欠采样马赛克块。
vec3 uwSurfaceSourced(vec2 pEnu, float t, float detailK) {
  vec2 p = u_waveOrigin + pEnu * u_waveSxy;
  vec4 wv = waterSurface(p, u_waveFocus, u_waveTime, u_waveScale);
  float waveScale = clamp(u_waveScale, 0.0, 1.0);
  vec2 uv = p / u_normalTile;
  uv += (1.0 - u_fftOn) * u_waveTime * vec2(0.006, 0.003);
  vec4 spectrum = texture(u_nm, fract(uv));
  vec2 slopeA = waterSpectrumSlope(spectrum.rgb);
  float windward = clamp(0.57 + dot(slopeA + wv.yz, vec2(0.9, 1.9)), 0.0, 1.0);

  // 柔和次级旋转谱（与水上 shaders.ts 对齐，保持舒展连贯的海浪折射轮廓）
  mat2 rotB = mat2(0.7986, -0.6018, 0.6018, 0.7986);
  vec2 stretchB = vec2(1.0, 1.18);
  vec2 uvB = (rotB * uv) * (5.2 * stretchB) + vec2(0.31, 0.57) + vec2(0.008, -0.005) * u_waveTime;
  vec3 fineB = texture(u_nm, fract(uvB)).rgb * 2.0 - 1.0;
  vec2 rawB = (-fineB.xy / max(fineB.z, 0.45)) * stretchB;
  vec2 slopeB = (transpose(rotB) * rawB) * (0.65 + 0.35 * windward) * 0.15;

  // 轻度近景解析毛细波：丝滑无颗粒，给天窗边缘与窗外水幕提供流动液态浪纹
  vec2 microGrad = vec2(0.0);
  float nearRipple = detailK * detailK;
  if (nearRipple > 0.01) {
    mat2 windFrame = mat2(0.8910, 0.4540, -0.4540, 0.8910);
    vec2 aniso = vec2(0.95, 1.85);
    vec2 wp = (windFrame * pEnu) * aniso;
    vec3 n1 = uwNoise2D(wp * 0.95 + vec2(t * 0.42, -t * 0.28));
    vec2 localG = (n1.yz * 0.058) * aniso;
    microGrad = (transpose(windFrame) * localG) * (0.45 + 0.55 * windward) * nearRipple;
  }

  float chopWeight = clamp(detailK * 1.1 + 0.14, 0.0, 1.0);
  float ripGain = max(u_surfaceRipple, 0.0);
  vec2 slope = wv.yz * (0.65 + 0.35 * ripGain) + (slopeA * 0.58 + slopeB * chopWeight * 1.25) * waveScale * ripGain;
  return vec3(wv.x + fftHeightRaw(p) * wv.w * u_waveScale, slope * u_waveSxy + microGrad * waveScale * ripGain);
}

// 统一入口：有水面源走同源波场，拿不到（无网格/降级）才用旧程序化涌浪波列回退。
vec3 uwSurfaceWave(vec2 pEnu, float t, float detailK) {
  if (u_hasWave > 0.5) return uwSurfaceSourced(pEnu, t, detailK);
  // 回退：原 3 组中涌 + 共用蕾丝（改造前的完整口径，行为与旧版逐字一致）
  float h = 0.0;
  vec2 grad = vec2(0.0);
  {
    vec2 d = vec2(0.866, 0.500);
    float k = 6.2831853 / 6.2;
    float a = 0.062;
    float ph = dot(d, pEnu) * k - t * 2.15 + 0.4;
    h += a * sin(ph);
    grad += a * k * d * cos(ph);
  }
  {
    vec2 d = vec2(-0.422, 0.906);
    float k = 6.2831853 / 3.1;
    float a = 0.036;
    float ph = dot(d, pEnu) * k - t * 2.95 + 1.9;
    h += a * sin(ph);
    grad += a * k * d * cos(ph);
  }
  {
    vec2 d = vec2(0.292, -0.956);
    float k = 6.2831853 / 1.65;
    float a = 0.022;
    float ph = dot(d, pEnu) * k - t * 3.85 + 3.2;
    h += a * sin(ph);
    grad += a * k * d * cos(ph);
  }
  vec3 rip = uwSurfaceRipple(pEnu, t, detailK);
  return vec3(h + rip.x, grad + rip.yz);
}

// 仅求水面高程（供仰视水面求根迭代复用，避免重复内联法线纹理采样与细波坡度计算导致 FXC 编译膨胀）。
float uwSurfaceHeightOnly(vec2 pEnu, float t) {
  if (u_hasWave > 0.5) {
    vec2 p = u_waveOrigin + pEnu * u_waveSxy;
    vec4 wv = waterSurface(p, u_waveFocus, u_waveTime, u_waveScale);
    return wv.x + fftHeightRaw(p) * wv.w * u_waveScale;
  }
  float h = 0.0;
  h += 0.062 * sin(dot(vec2(0.866, 0.500), pEnu) * (6.2831853 / 6.2) - t * 2.15 + 0.4);
  h += 0.036 * sin(dot(vec2(-0.422, 0.906), pEnu) * (6.2831853 / 3.1) - t * 2.95 + 1.9);
  h += 0.022 * sin(dot(vec2(0.292, -0.956), pEnu) * (6.2831853 / 1.65) - t * 3.85 + 3.2);
  return h;
}

vec3 uwDeepBlue(vec3 rdENU, vec3 light);

// 天空半球环境贴图坐标换算（uv.y=0 为天顶、uv.y=1 为地平线）。
vec2 uwSkyEnvUV(vec3 dir) {
  float domeElev = mix(0.025, 1.0, clamp(dir.z, 0.0, 1.0));
  return vec2(
    atan(dir.y, dir.x) / 6.283185307 + 0.5,
    acos(clamp(domeElev, 0.0, 1.0)) / 1.570796327
  );
}

// 凸透镜折射天空与白云：在线性 HDR 空间采样 512×256 实时天空半球环境图，
// 沿水→空透镜边缘引入轻微光学 RGB 色散，完整保留蓝天高饱和渐变与洁白高亮云团，
// 彻底去除旧版低仰角 grazeTint 灰青压暗，使仰视水面如清澈水透镜般透出外界蓝天白云。
vec3 uwRefractedSky(vec3 refrENU, vec3 sunENU, float t, float lensEdge) {
  float elev = clamp(refrENU.z, 0.015, 1.0);
  if (u_skyEnvOn > 0.5) {
    vec2 uvG = uwSkyEnvUV(refrENU);
    // 透镜边缘光学微色散（红光折射率略低偏向高仰角，蓝光略高偏向低仰角）
    float disp = 0.008 * clamp(lensEdge, 0.0, 1.0);
    vec2 uvR = vec2(uvG.x, clamp(uvG.y - disp, 0.002, 0.995));
    vec2 uvB = vec2(uvG.x, clamp(uvG.y + disp, 0.002, 0.995));
    vec3 envCol = vec3(
      texture(u_skyEnv, uvR).r,
      texture(u_skyEnv, uvG).g,
      texture(u_skyEnv, uvB).b
    );
    vec3 skyLin = pow(max(envCol, vec3(0.0)), vec3(2.2));
    // 适度拉开蓝天蔚蓝与洁白云团的线性明暗对比，保持透镜内天空清透鲜亮
    float zenithGain = 0.92 + 0.34 * elev;
    vec3 waterSky = skyLin * u_skyGain * vec3(0.92, 1.02, 1.08) * zenithGain;
    // 仅在极贴地平线 2° 内做轻柔清透亮青衔接，不再把透镜边缘整圈涂成灰暗青斑
    vec3 rimTint = vec3(0.10, 0.36, 0.52);
    return mix(rimTint, waterSky, smoothstep(0.01, 0.055, elev));
  }
  // 鲜明通透的天蓝色穹顶（与洁白云团拉开清晰层次）
  vec3 horizon = vec3(0.54, 0.84, 1.00);
  vec3 zenith = vec3(0.08, 0.48, 0.96);
  vec3 sky = mix(horizon, zenith, pow(elev, 0.48));

  // 程序化积云穹顶（投影至高空平面）：留出充足蓝天间隙的洁白云团
  vec2 cloudPos = refrENU.xy / (elev + 0.24) * 1.05 + vec2(t * 0.008, t * 0.004);
  float cBase = uwFbm2(cloudPos);
  float cDetail = uwFbm2(cloudPos * 2.9 - vec2(t * 0.012, -t * 0.006));
  float cloud = smoothstep(0.50, 0.78, cBase * 0.68 + cDetail * 0.32);
  float sunDot = max(dot(refrENU, sunENU), 0.0001);
  vec3 cloudShade = mix(vec3(0.62, 0.78, 0.92), vec3(1.22, 1.23, 1.24), smoothstep(0.36, 0.84, cBase + 0.26 * sunDot));
  cloudShade += vec3(0.24, 0.22, 0.18) * pow(sunDot, 5.0);
  vec3 procSky = mix(sky, cloudShade, cloud * smoothstep(0.02, 0.22, elev) * 0.94);
  vec3 skyLin = pow(max(procSky, vec3(0.0)), vec3(2.2));
  vec3 sunGlow = vec3(1.0, 0.99, 0.96) * (
    pow(sunDot, 6.0) * 0.32 +
    pow(sunDot, 30.0) * 0.85 +
    pow(sunDot, 160.0) * 2.10
  );
  return skyLin * (u_skyGain / 1.18) * vec3(0.90, 1.01, 1.07) * (0.86 + 0.36 * elev) + sunGlow;
}

${SAND_GLSL}

// 反射射线与低频实测高程场迭代求交。未命中、越界或超出可见水程时保留水体背景。
vec3 uwReflectBed(vec3 body, vec2 surfaceXY, float surfaceZ, vec3 mirror, vec3 sunENU) {
  if (u_bedScale <= 0.0 || mirror.z >= -0.025) return body;
  vec2 hitXY = surfaceXY;
  float path = 0.0, depth = 0.0;
  int refN = uwDynCap(3);
  for (int i = 0; i < refN; ++i) {
    vec2 bedUV = (hitXY - u_bedRect.xy) / u_bedRect.zw;
    if (any(lessThan(bedUV, vec2(0.0))) || any(greaterThan(bedUV, vec2(1.0)))) return body;
    float h = mix(u_bedRange.x, u_bedRange.y, textureLod(u_reflectBed, bedUV, 0.0).r) * u_bedScale;
    depth = surfaceZ - h;
    float nextPath = depth / -mirror.z;
    if (nextPath <= 0.0 || nextPath >= 36.0) return body;
    if (i == 2 && abs(nextPath - path) > 0.25) return body;
    path = nextPath;
    hitXY = surfaceXY + mirror.xy * u_waveSxy * path;
  }
  float sunPath = depth / max(0.35, sunENU.z);
  vec3 light = exp(-uwKExt() * (path + sunPath));
  float fade = (1.0 - smoothstep(18.0, 36.0, path)) * smoothstep(-0.08, 0.28, sunENU.z);
  vec3 sand = uwSandAlbedo(hitXY - u_bedRect.xy, depth);
  vec3 sandLin = pow(max(sand, vec3(0.0)), vec3(2.2));
  return mix(body, sandLin * (0.28 + 0.30 * max(sunENU.z, 0.0)), light * fade * 0.42);
}

// 多向交叉液态波面微法线：兼顾中短波交叉液态涟漪与有机域扭曲，
// 在斯涅尔窗边缘形成晃动碎裂的蓝天透镜波瓣，并在全内反射区呈现晶莹细腻的液态涟漪而非粗钝横条。
vec2 uwLiquidCrossGrad(vec2 pSurf, float t, float tSurf) {
  vec2 g = vec2(0.0);
  float wMid = 1.0 - smoothstep(10.0, 42.0, tSurf);
  float wShort = 1.0 - smoothstep(6.0, 26.0, tSurf);
  float wCap = 1.0 - smoothstep(3.0, 15.0, tSurf);
  // 双频域扭曲打破规则波列，使液态波面呈现真实自然的有机波包
  float warpA = sin(pSurf.x * 0.37 - pSurf.y * 0.29 + t * 0.55) * 1.25;
  float warpB = cos(pSurf.x * 0.23 + pSurf.y * 0.41 - t * 0.46) * 1.05;
  {
    vec2 d = vec2(0.88, 0.47);
    float ph = dot(pSurf, d) * 1.45 + warpA - t * 2.05;
    g += d * cos(ph + 0.35 * sin(ph)) * (0.14 * wMid);
  }
  {
    vec2 d = vec2(-0.56, 0.83);
    float ph = dot(pSurf, d) * 2.45 + warpB - t * 2.75;
    g += d * cos(ph + 0.30 * sin(ph)) * (0.14 * wShort);
  }
  {
    vec2 d = vec2(0.35, -0.94);
    float ph = dot(pSurf, d) * 4.10 - warpA * 0.65 - t * 3.50;
    g += d * cos(ph + 0.22 * sin(ph)) * (0.11 * wShort);
  }
  {
    vec2 d = vec2(-0.84, -0.54);
    float ph = dot(pSurf, d) * 7.20 + warpB * 0.45 - t * 4.45;
    g += d * cos(ph) * (0.075 * wCap);
  }
  return g;
}

// 物理水下仰视液态水面底面（鱼眼凸透镜斯涅尔窗 + 清透液态水银全内反射 + 多向碎波折射）：
// 窗内如水透镜般清晰折射实时蓝天白云、太阳耀斑与微色散亮边；
// 窗外全内反射呈现清澈深海蔚蓝与晶莹青银水银光泽，彻底消除掠射角灰暗斑马横条纹。
vec3 uwWaterUnderside(vec3 rdENU, vec3 roENU, vec3 sunENU, float tSurf, float t, vec3 w, float detailK, vec3 objectColor, float objectThrough) {
  vec2 pSurf = roENU.xy + rdENU.xy * tSurf;
  float ripGain = max(u_surfaceRipple, 0.0);
  // 掠射角（低仰角）压制低频粗涌坡度，防止透视压缩成灰暗水平横条；高仰角保留丰富波腹凹凸以塑造晃动水透镜。
  float elevGate = smoothstep(0.05, 0.36, rdENU.z);
  vec2 crossG = uwLiquidCrossGrad(pSurf, t, tSurf) * (0.35 + 0.65 * elevGate) * (0.45 + 0.55 * ripGain);
  vec2 surfSlope = w.yz * mix(0.14, 0.68, detailK * elevGate) + crossG;
  vec3 nUp = normalize(vec3(-surfSlope, 1.0));
  // 相机→水面视线与法线夹角 ci；配合 eta（默认 1.16，滑杆 1.05..1.60）形成自然鱼眼斯涅尔窗。
  float ci = clamp(dot(rdENU, nUp), 0.0, 1.0);
  float eta = clamp(u_eta, 1.02, 1.80);
  float k = 1.0 - eta * eta * (1.0 - ci * ci);
  float ct = sqrt(max(k, 0.00001));
  // 临界角自然软边：既保持液态水透镜清晰边界，又避免锯齿硬线
  float edge = clamp(0.65 * fwidth(k), 0.008, 0.11);
  float window = smoothstep(-edge, edge, k);
  // 水→空精确菲涅尔 rs/rp
  float rs = (eta * ci - ct) / (eta * ci + ct);
  float rp = (ci - eta * ct) / (ci + eta * ct);
  float fresnel = 0.5 * (rs * rs + rp * rp);
  // 窗内适度抑制临界角内缘过重菲涅尔反射，让透镜里的蓝天白云清澈通透、不易被发灰反射覆盖
  float trans = window * (1.0 - fresnel * 0.72);
  vec3 above = normalize(eta * (rdENU - ci * nUp) + ct * nUp);
  vec3 snorkel = normalize(vec3(sunENU.x * 0.76, sunENU.y * 0.66, 0.71 + sunENU.z * 0.28));
  float sunVis = pow(clamp(dot(rdENU, snorkel), 0.0, 1.0), 16.0);
  float wavering = pow(clamp(dot(above, sunENU), 0.0, 1.0), 26.0);
  float sunAccess = 1.0;
  if (u_skyEnvOn > 0.5) {
    vec2 sunUV = uwSkyEnvUV(sunENU);
    sunAccess = mix(0.25, 1.0, texture(u_skyEnv, sunUV).a);
  }
  float sunDay = smoothstep(0.0, 0.14, sunENU.z) * sunAccess;
  float foamSeed = 0.0;
  if (u_hasWave > 0.5) {
    vec2 pw = u_waveOrigin + pSurf * u_waveSxy;
    foamSeed = texture(u_nm, fract(pw / u_normalTile)).a;
  }
  // 透镜边缘光学色散强度：窗心锐利零色散，贴近临界角弯曲边缘泛出自然玻璃透镜色散
  float lensEdge = smoothstep(0.45, 0.02, max(k, 0.0));
  vec3 through = uwRefractedSky(above, sunENU, t, lensEdge)
               + vec3(1.0, 0.96, 0.84) * (sunVis * 0.34 + wavering * 1.55) * sunDay;
  vec3 objectLin = pow(max(objectColor, vec3(0.0)), vec3(2.2));
  through = mix(through, objectLin * vec3(0.86, 0.98, 1.04), objectThrough);

  // 全内反射（TIR）清透液态水银镜面：
  // 取消旧版低频暗条乘算，改用清澈深海蔚蓝镜底 + 柔和海底碧青向上散射 + 晶莹液态银青高光 + 透镜临界角折射亮边。
  vec3 mirror = reflect(rdENU, nUp);
  float tirK = clamp(u_tirContrast, 0.0, 2.5);
  float slopeMag = length(surfSlope);
  float mirSun = clamp(dot(mirror, -snorkel) * 0.5 + 0.5, 0.0, 1.0);
  float mirDown = clamp(-mirror.z, 0.0, 1.0);
  float rippleLit = clamp(0.5 + 0.5 * dot(surfSlope, normalize(sunENU.xy + vec2(1e-4, 0.0))) * 1.35, 0.0, 1.0);
  // 镜底保持通透湛蓝（下限 0.82，绝不压成脏灰黑横带）
  vec3 deepMirror = uwDeepBlue(mirror, snorkel) * (0.82 + 0.28 * rippleLit) * (0.78 + 0.32 * sunDay);
  vec3 causticBounce = vec3(0.024, 0.245, 0.345) * pow(mirDown, 0.78) * (0.58 + 0.52 * rippleLit) * (0.60 + 0.55 * mirSun) * sunDay;
  // 液态水银波腹高光 + 临界角外缘清透水透镜折射银青亮边（消除暗闷边界）
  vec3 halfS = normalize(snorkel - rdENU);
  float mercurySpec = pow(max(dot(nUp, halfS), 0.0), 24.0) * smoothstep(0.03, 0.22, slopeMag) * (0.35 + 0.65 * detailK);
  float critGlow = exp(-max(-k, 0.0) * 6.5) * (1.0 - window) * (0.45 + 0.55 * detailK);
  // 贴近临界角外缘的波面微透天光（复用已采样的 through 避免重复内联 uwRefractedSky），使水透镜与全内反射区呈现晶莹衔接
  vec3 back = deepMirror + causticBounce * (0.55 + 0.35 * tirK)
            + through * (0.30 * critGlow * (0.55 + 0.45 * elevGate))
            + vec3(0.24, 0.64, 0.80) * (mercurySpec * 1.35 + critGlow * 0.30) * sunDay * (0.65 + 0.35 * tirK);
  // 远距掠射平缓融进清澈深海蓝体，彻底消除平仰视角下的水平灰暗条带
  float graze = 1.0 - smoothstep(0.06, 0.34, ci);
  float farFade = smoothstep(14.0, 56.0, tSurf);
  vec3 horizonWater = uwDeepBlue(rdENU, snorkel) + vec3(0.012, 0.088, 0.135) * exp(-0.045 * u_depth) * sunDay;
  back = mix(back, horizonWater, clamp(max(graze * 0.88, farFade * 0.78), 0.0, 0.95));

  if (window < 1.0 && u_bedScale > 0.0) {
    vec2 surfaceXY = u_cameraWaterXY + rdENU.xy * tSurf * u_waveSxy;
    vec3 openWater = back;
    back = uwReflectBed(openWater, surfaceXY, u_seaZ + u_camRelZ + rdENU.z * tSurf, mirror, sunENU);
    back = mix(back, openWater, window);
  }
  // 仅保留极克制的真实碎浪微沫
  float surfFoam = smoothstep(0.58, 0.95, foamSeed) * detailK * elevGate * 0.08;
  vec3 airCol = vec3(0.62, 0.90, 0.98) * (0.78 + 0.32 * sunDay);
  return mix(mix(back, through, trans), airCol, surfFoam);
}

// 4 阶 value noise 场（demo field 通道的片元内等效；archive UW_FIELD_GLSL 逐字）。
float uwVHash(vec3 p) {
  vec3 p3 = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
float uwValue3(vec3 p, float cells) {
  vec3 a = p * cells;
  vec3 i0 = floor(a);
  vec3 i1 = i0 + 1.0;
  vec3 t = fract(a);
  t = t * t * (3.0 - 2.0 * t); // smoothstep(0,1,·)
  float x0 = mod(i0.x, cells), x1 = mod(i1.x, cells);
  float y0 = mod(i0.y, cells), y1 = mod(i1.y, cells);
  float z0 = mod(i0.z, cells), z1 = mod(i1.z, cells);
  return mix(
    mix(mix(uwVHash(vec3(x0, y0, z0)), uwVHash(vec3(x1, y0, z0)), t.x),
        mix(uwVHash(vec3(x0, y1, z0)), uwVHash(vec3(x1, y1, z0)), t.x), t.y),
    mix(mix(uwVHash(vec3(x0, y0, z1)), uwVHash(vec3(x1, y0, z1)), t.x),
        mix(uwVHash(vec3(x0, y1, z1)), uwVHash(vec3(x1, y1, z1)), t.x), t.y),
    t.z);
}
// 轻量 2 阶 3D 值噪声：焦散域扰动与体积光柱步进共用，在保持自然层次的同时大幅缩减 FXC 展开体量。
vec2 uwFieldSampleFast(vec3 p) {
  float n0 = uwValue3(p, 8.0);
  float n1 = uwValue3(p, 16.0);
  return vec2(n0 * 0.64 + n1 * 0.36, n0);
}

// 阶段六：焦散汇聚比改由 causticField pass（demo causticCode 光子溅射）产出的
// 768² 光场纹理承担；此处的旧解析 12 分量余弦坡度列已删除（稀疏细线根因）。

// 深水背景色（线性光空间）：底部深海靛蓝、平视清澈宝石钴蓝、仰视通透亮碧蓝，零灰白雾浊感。
vec3 uwDeepBlue(vec3 rdENU, vec3 light) {
  float above = smoothstep(-0.55, 0.56, rdENU.z);
  float glow = pow(clamp(dot(rdENU, light), 0.0, 1.0), 8.0);
  // 线性域高饱和深海色，配合统一单次 ACES + sRGB 编码呈现出深邃清透的海洋蓝
  vec3 tintNorm = clamp(u_tint * vec3(1.15, 1.08, 1.05), vec3(0.01), vec3(1.0));
  vec3 lowCol = tintNorm * vec3(0.018, 0.032, 0.072);
  vec3 midCol = tintNorm * vec3(0.045, 0.145, 0.255);
  vec3 highCol = tintNorm * vec3(0.095, 0.345, 0.485);
  vec3 grad = mix(lowCol, midCol, smoothstep(0.0, 0.58, above));
  grad = mix(grad, highCol, smoothstep(0.45, 1.0, above * above));
  return grad + glow * (tintNorm * vec3(0.18, 0.46, 0.54) + vec3(0.03, 0.09, 0.12));
}

// 统一线性域 ACES Filmic 色调映射 + 单次标准 sRGB 编码：彻底消除旧版对 sRGB 重复 pow(1/2.2) 导致的整屏灰白雾洗。
vec3 uwEncodeLinear(vec3 lin) {
  vec3 c = max(lin, vec3(0.0));
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
}

// 计算 3D 场景受光表面的 RGB 微色散焦散增益（线性空间）：亮网锐利清透、暗槽沉稳立体。
vec3 uwSeabedCausticsGain(vec3 roENU, vec3 rdENU, vec3 sunENU, float dist, float effDepth, float t) {
  if (u_causticsAmt <= 0.001) return vec3(1.0);
  if (u_causticsOn < 0.5) return vec3(1.0);
  if (dist > 140.0) return vec3(1.0);
  vec3 relPos = rdENU * dist;
  float bedDepth = effDepth - relPos.z;
  if (bedDepth <= 0.05) return vec3(1.0);

  // 屏幕导数重建海底/礁石/水草局部几何法线：焦散随 3D 坡面起伏自然明暗分布。
  vec3 dPdx = dFdx(relPos);
  vec3 dPdy = dFdy(relPos);
  vec3 geoN = cross(dPdx, dPdy);
  float nLen = length(geoN);
  geoN = nLen > 1e-6 ? (geoN / nLen) : vec3(0.0, 0.0, 1.0);
  if (dot(geoN, rdENU) > 0.0) geoN = -geoN;

  vec3 light = normalize(vec3(sunENU.x * 0.76, sunENU.y * 0.66, 0.71 + sunENU.z * 0.28));
  float sunFacing = pow(max(dot(geoN, light), 0.0), 0.78) * smoothstep(0.0, 0.20, sunENU.z);

  vec2 bedXY = roENU.xy + relPos.xy;
  vec2 q = bedXY + light.xy * (bedDepth / light.z);
  vec2 cloud = uwFieldSampleFast(vec3(q * 0.042, t * 0.009 + 0.491));
  vec2 cuv = (q + 0.31 * cloud) / 17.0;
  float blur = 0.00058 + 0.000078 * max(0.0, bedDepth);
  vec2 ca = vec2(0.934, 0.36) * blur;
  vec2 cb = vec2(-ca.y, ca.x);
  // RGB 轻微日光色散：浅近景焦散亮网边缘泛出自然日光棱镜分离感。
  vec2 disp = normalize(light.xy + vec2(0.001, 0.0005)) * (0.0020 * (1.0 - smoothstep(8.0, 32.0, dist)));
  float cR = textureLod(u_caustics, cuv + disp, 0.0).x * 0.48
           + 0.26 * (textureLod(u_caustics, cuv + disp + ca, 0.0).x + textureLod(u_caustics, cuv + disp - ca, 0.0).x);
  float cG = textureLod(u_caustics, cuv, 0.0).x * 0.40
           + 0.15 * (textureLod(u_caustics, cuv + ca, 0.0).x + textureLod(u_caustics, cuv - ca, 0.0).x
                   + textureLod(u_caustics, cuv + cb, 0.0).x + textureLod(u_caustics, cuv - cb, 0.0).x);
  float cB = textureLod(u_caustics, cuv - disp, 0.0).x * 0.48
           + 0.26 * (textureLod(u_caustics, cuv - disp + cb, 0.0).x + textureLod(u_caustics, cuv - disp - cb, 0.0).x);
  vec3 focus = vec3(cR, cG, cB);
  // 线性域需要更大动态范围以呈现真实清澈海底的跃动阳光光网（亮脊可达 ~2.1x、暗槽 ~0.55x）
  vec3 fluxDelta = (focus - 1.0) / (1.0 + 0.55 * abs(focus - 1.0));
  vec3 focusGain = max(vec3(0.42), 1.0 + fluxDelta * mix(0.75, 1.48, smoothstep(0.26, 0.72, cloud.x)));

  float depthMask = smoothstep(0.05, 0.55, bedDepth) * exp(-bedDepth * 0.038);
  float distMask = 1.0 - smoothstep(14.0, 62.0, dist);
  return mix(vec3(1.0), mix(vec3(1.0), focusGain, u_causticsAmt), depthMask * distMask * sunFacing);
}

// 在归一化船壳空间求朝太阳的半射线最近点；只衰减穿过壳体的直射光。
float uwSunAccess(vec3 p, vec3 lightDir) {
  vec3 closest = p + lightDir * max(0.0, -dot(p, lightDir));
  return smoothstep(0.91, 1.05, dot(closest, closest));
}

// 水下体积内散射（单次散射解析积分）：近处保留海底清透青绿，远处平滑化为深邃蔚蓝大海
vec3 uwInScatter(vec3 rdENU, float dist, vec3 sunENU) {
  vec3 kExt = uwKExt();
  vec3 kFog = uwKFog();
  vec3 a = max(kExt - kFog * rdENU.z, kExt * 0.55);
  vec3 integral = (1.0 - exp(-a * dist)) / max(a, vec3(1e-4));

  // 上方来光更亮，越深越沉静；俯视角地板压到 0.35 去自辉白
  vec3 depthFall = exp(-kFog * u_depth);
  float mu = max(dot(rdENU, sunENU), 0.0);
  float upLift = 0.35 + 0.52 * clamp(rdENU.z * 0.5 + 0.5, 0.0, 1.0);
  float phase = 1.02 + 0.52 * (mu * mu * mu);

  // 浅处碧青、深远处沉稳蔚蓝（饱和化：旧 0.30/0.62/1.16 派生色被 tint 乘淡）
  vec3 deepTint = u_tint * vec3(0.26, 0.66, 1.22);
  vec3 shallowTint = u_tint * vec3(0.90, 1.14, 1.08);
  vec3 waterGlow = mix(deepTint, shallowTint, clamp(upLift * exp(-u_depth * 0.055), 0.0, 1.0));
  // demo 无均匀内散射veil（水色靠 deepBlue 背景＋trans 混合）；本项降级为辅助氛围 0.30
  return waterGlow * kExt * depthFall * integral * phase * upLift * UW_VEIL;
}

// 物理水下柔和宽幅体积阳光光柱（God Rays）：
// 采用平滑低频双波群聚光场（无高频硬细条纹）+ 近景 0..3.5m 空间留白（绝不贴在镜头或近景草丛前）+
// 顶部近水面柔和亮源与水深 Beer-Lambert 光谱衰减，在任意平视/仰视视角下呈现自然通透的丁达尔体积光幕。
vec3 uwLightShafts(vec3 roENU, vec3 rdENU, vec3 sunENU, float maxDist, float t) {
  if (u_shafts <= 0.001 || sunENU.z <= 0.0) return vec3(0.0);
  float gate = mix(0.45, 1.0, smoothstep(-0.68, 0.30, rdENU.z));
  float d = min(44.0, maxDist);
  if (d <= 1.2) return vec3(0.0);

  // 平均浪面折射光向：正午叠加自然轻微斜折角，使光幕呈现真实透视发散感
  vec2 horizontal = sunENU.xy / 1.333;
  float hLen = length(horizontal);
  vec2 tiltDir = hLen > 0.04 ? (horizontal / hLen) : vec2(0.58, -0.81);
  vec2 slantHoriz = horizontal + tiltDir * (0.28 * smoothstep(0.62, 0.99, sunENU.z));
  slantHoriz = slantHoriz * min(1.0, 0.72 / max(length(slantHoriz), 0.001));
  vec3 light = normalize(vec3(slantHoriz, sqrt(max(0.05, 1.0 - dot(slantHoriz, slantHoriz)))));
  gate *= smoothstep(0.0, 0.08, sunENU.z);
  float mu = clamp(dot(light, rdENU), 0.0, 1.0);
  // 真实水下前向散射相函数：平视柔和通透、仰向光源自然明亮
  float phase = 0.022 + 0.085 * (mu * mu) + 0.24 * pow(mu, 5.0);

  mat3 enuToShadow = u_worldToShadow * mat3(u_eastWC, u_northWC, u_upWC);
  vec3 shadowEye = u_shadowEye;
  vec3 shadowRay = enuToShadow * rdENU;
  vec3 shadowLight = normalize(enuToShadow * light);
  float jitter = 0.30 + 0.40 * uwIgn(gl_FragCoord.xy);
  vec3 sum = vec3(0.0);
  float prevH = 1.0;
  const int STEPS = 20;
  // 用无约束连续动态上界阻止 Windows ANGLE/FXC 静态折叠常量并暴力 [unroll] 20 份 3D 噪声导致数秒编译冻屏。
  int stepLimit = uwDynCap(STEPS);

  for (int i = 0; i < stepLimit; i++) {
    float u0 = (float(i) + jitter) / float(STEPS);
    // 20 步从近中景向远景平滑展开，收敛抖动幅值消除细沙粒感，跳过贴脸 0..1.2m 避免竖条贴屏假感。
    float h = mix(1.2, d, u0 * (0.42 + 0.58 * u0));
    float stepSize = max(h - prevH, 0.08);
    prevH = h;

    vec3 pENU = roENU + rdENU * h;
    float pAbove = rdENU.z * h - u_depth;
    if (pAbove > 0.15) continue;
    float depthAtP = max(-pAbove, 0.0);
    // 沿折射斜光方向投回波面：宽幅低频波群塑造柔软羽化的主光幕，彻底消除硬细条白线。
    vec2 st = pENU.xy - light.xy * (pAbove / max(light.z, 0.24));
    vec2 macro = uwFieldSampleFast(vec3(st * 0.036, 0.491 + t * 0.005));
    float macroCurtain = pow(smoothstep(0.32, 0.80, macro.x * 0.65 + 0.35 * macro.y), 1.45);
    vec2 medium = uwFieldSampleFast(vec3(st * 0.084, 0.217 + t * 0.009));
    float softRibs = smoothstep(0.28, 0.84, 0.58 * medium.x + 0.42 * medium.y);
    float beam = macroCurtain * (0.50 + 0.78 * softRibs);
    if (beam <= 0.005) continue;

    // 焦散仅做 18% 柔和波光呼吸，避免高频尖峰把体积光切成生硬细白丝。
    float flux = 0.84;
    if (u_causticsOn > 0.5) {
      vec2 cUV = (st + 0.18 * macro) / 17.0;
      float lens = clamp(textureLod(u_caustics, cUV, 0.0).x, 0.0, 1.8);
      flux = 0.76 + 0.24 * smoothstep(0.2, 1.6, lens);
    }

    // 近景 1.5..6.8m 平滑留白，使光幕真实悬浮于中远景水体而非贴在前景草丛前。
    float nearClear = smoothstep(1.5, 6.8, h);
    vec3 depthSpec = exp(-UW_K_EXT * u_abs * depthAtP * 0.78);
    float topGlow = 1.0 + 0.65 * exp(-depthAtP * 0.45);
    float viewAtten = exp(-0.052 * h);
    float access = u_shadowActive > 0.5 ? uwSunAccess(shadowEye + shadowRay * h, shadowLight) : 1.0;
    sum += depthSpec * (access * beam * flux * nearClear * topGlow * viewAtten * stepSize);
  }

  vec3 sunTint = mix(vec3(0.30, 0.84, 0.98), vec3(0.86, 0.99, 0.94), 0.25 + 0.75 * mu * mu);
  return sunTint * sum * phase * gate * u_shafts * 0.36;
}

// 真实物理水下上升气泡（空心扁球体 + 全内反射银青玻璃环 + 太阳镜面高光 + 螺旋上浮）与柔和悬浮微尘。
// 取代旧版平坦实心白圆点：直接在 body 上同时施加气泡中心暗折射压暗与玻璃边缘高光。
void uwApplyBubblesAndSnow(inout vec3 body, vec3 roENU, vec3 rdENU, vec3 sunENU, float maxDist, float t) {
  if (u_snow <= 0.001) return;
  vec3 kExt = UW_K_EXT * u_abs;
  float sunDay = smoothstep(-0.02, 0.22, sunENU.z);
  vec2 horizSun = sunENU.xy / 1.333;
  vec3 lightDir = normalize(vec3(horizSun, sqrt(max(0.0, 1.0 - dot(horizSun, horizSun)))));
  vec3 halfVec = normalize(lightDir - rdENU);

  // 构建与视线正交的水平右/上基向量，用于计算扁球气泡屏幕投影与真实 3D 球面法线。
  vec3 refUp = abs(rdENU.z) > 0.96 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0);
  vec3 camRight = normalize(cross(rdENU, refUp));
  vec3 camUp = cross(camRight, rdENU);
  float vpH = max(czm_viewport.w, 600.0);

  // ---- 第 1 层：物理折射上升气泡（3 个近中景壳层，自然成串且尺寸各异）----
  const float B_SHELLS[3] = float[3](2.2, 4.4, 7.6);
  const float B_CELLS[3]  = float[3](0.92, 1.45, 2.25);
  // 连续动态上界阻止 FXC 将 3×2 嵌套气泡与 3 层微尘完整展开导致编译暴涨
  int bLayerCount = uwDynCap(3);

  for (int i = 0; i < bLayerCount; i++) {
    float fi = float(i);
    float shellD = B_SHELLS[i];
    if (shellD >= maxDist) continue;
    float cell = B_CELLS[i];

    // 气泡持续匀速上浮（略受洋流侧漂）；体素内部再叠独立螺旋摆动。
    vec3 riseDrift = vec3(t * 0.03, -t * 0.02, t * (0.26 - 0.03 * fi));
    vec3 pWorld = roENU + rdENU * shellD;
    vec3 q = (pWorld - riseDrift) / cell;
    vec3 id = floor(q);

    float h = uwHash3(id + vec3(fi * 31.7, fi * 13.1, fi * 47.3));
    // 约 26% 体素生成自然上升气泡，稀疏通透又有灵动生机。
    if (h > 0.26) continue;

    vec3 j = vec3(
      uwHash3(id + vec3(2.3, 5.7, 1.9)),
      uwHash3(id + vec3(8.1, 3.4, 6.2)),
      uwHash3(id + vec3(4.9, 9.3, 2.7))
    );
    float sizeRand = fract(h * 53.7);
    // 流体力学螺旋摆动：气泡上升时沿水平面微幅左右摇摆。
    float wobPhase = h * 62.83 + t * (2.2 + 1.4 * sizeRand);
    vec3 wobble = vec3(sin(wobPhase), cos(wobPhase * 0.87), 0.0) * (0.035 * cell);
    vec3 center = (id + 0.22 + 0.56 * j) * cell + riseDrift + wobble;

    // 同一气柱可附带 1 颗尾随微气泡（仅 45% 概率），打破均匀点阵感。
    int subCount = fract(h * 19.3) <= 0.45 ? 2 : 1;
    for (int sub = 0; sub < subCount; sub++) {
      vec3 cPos = sub == 0 ? center : (center + vec3(sin(wobPhase + 1.6) * 0.055, cos(wobPhase) * 0.055, -0.095 - 0.06 * sizeRand));
      vec3 toB = cPos - roENU;
      float proj = dot(toB, rdENU);
      if (proj <= 0.55 || proj >= maxDist) continue;
      if (abs(proj - shellD) > cell * 0.78) continue;

      // 真实气泡半径（毫米~厘米级）：近处可见精致玻璃空心球（3.5~9.5 px），远景自然缩小成微珠。
      float worldPerPx = proj * 2.0 / vpH;
      float basePx = sub == 0 ? mix(3.2, 8.8, pow(sizeRand, 1.8)) : mix(1.8, 3.8, sizeRand);
      float rad = basePx * worldPerPx * mix(1.0, 0.58, fi / 2.0);
      // 较大气泡受浮力压扁成自然扁椭球（纵横比 0.80~0.94）。
      float oblate = mix(0.95, 0.79, sizeRand * (sub == 0 ? 1.0 : 0.4));

      vec3 perpVec = toB - rdENU * proj;
      float dx = dot(perpVec, camRight) / max(rad, 1e-5);
      float dy = dot(perpVec, camUp) / max(rad * oblate, 1e-5);
      float r2 = dx * dx + dy * dy;
      if (r2 >= 1.15) continue;

      // 边缘柔和抗锯齿 + 极近焦微景深柔焦（< 1.8m）。
      float aa = clamp(1.3 / max(basePx, 1.5), 0.10, 0.36);
      float sphereAlpha = 1.0 - smoothstep(1.0 - aa, 1.0 + aa * 0.5, sqrt(r2));
      if (sphereAlpha <= 0.002) continue;

      float nz = sqrt(max(1.0 - min(r2, 1.0), 0.0));
      vec3 nB = normalize(camRight * dx + camUp * dy - rdENU * nz);

      // 1) 空心玻璃内芯：水→气全内反射把深海暗色调折射进气泡中央，绝不是不透明死白圆点。
      float hollow = smoothstep(0.18, 0.86, nz);
      vec3 waterAtten = exp(-kExt * proj * 0.70);
      float depthAtB = max(u_depth - rdENU.z * proj, 0.0);
      float depthFade = exp(-depthAtB * 0.065);
      float vis = sphereAlpha * mix(0.92, 0.48, fi / 2.0) * clamp(u_snow, 0.0, 1.4);

      body *= mix(1.0, 0.58 + 0.22 * (1.0 - sunDay), hollow * vis * 0.65);

      // 2) 全内反射银青玻璃轮廓环（迎光顶缘亮、背光底缘呈柔和碧青折射反光）。
      float fres = pow(1.0 - nz, 2.35);
      float topLit = 0.38 + 0.62 * clamp(dot(nB, lightDir) * 0.5 + 0.5, 0.0, 1.0);
      vec3 tirRim = vec3(0.56, 0.90, 0.98) * fres * topLit * (0.42 + 0.58 * sunDay);
      // 气泡下缘微弱海底/水体二次内反射碧青月牙。
      float bottomCrescent = smoothstep(-0.05, -0.78, dy) * smoothstep(0.15, 0.85, 1.0 - nz) * 0.28;
      vec3 crescentCol = vec3(0.20, 0.68, 0.80) * bottomCrescent;

      // 3) 气泡上半球锐利太阳镜面高光点 + 对侧微小次级内反射点（真实玻璃水泡的核心观感标志）。
      float specPrimary = pow(max(dot(nB, halfVec), 0.0), 42.0) * (1.15 * sunDay);
      float specSecondary = pow(max(dot(-nB, halfVec), 0.0), 18.0) * fres * 0.32 * sunDay;
      vec3 glint = vec3(0.96, 1.0, 1.0) * (specPrimary + specSecondary);

      body += waterAtten * (tirRim + crescentCol + glint) * (0.55 + 0.45 * depthFade) * vis;
    }
  }

  // ---- 第 2 层：极微细半透明海洋悬浮微尘（Marine Snow，柔和絮状、低透明度，绝非死白点）----
  const float S_SHELLS[3] = float[3](2.8, 5.8, 10.5);
  const float S_CELLS[3]  = float[3](0.68, 1.15, 1.90);

  for (int i = 0; i < bLayerCount; i++) {
    float fi = float(i);
    float shellD = S_SHELLS[i];
    if (shellD >= maxDist) continue;
    float cell = S_CELLS[i];

    vec3 drift = vec3(t * (0.018 + 0.006 * fi), -t * 0.014, -t * 0.012);
    vec3 pWorld = roENU + rdENU * shellD;
    vec3 q = (pWorld - drift) / cell;
    vec3 id = floor(q);

    float h = uwHash3(id + vec3(fi * 17.3 + 5.1, fi * 9.1 + 3.7, fi * 23.7));
    if (h > 0.22) continue;

    vec3 j = vec3(
      uwHash3(id + vec3(1.7, 3.1, 5.9)),
      uwHash3(id + vec3(7.3, 2.3, 4.1)),
      uwHash3(id + vec3(9.7, 6.1, 1.3))
    );
    vec3 center = (id + 0.18 + 0.64 * j) * cell + drift;
    vec3 toP = center - roENU;
    float proj = dot(toP, rdENU);
    if (proj <= 0.6 || proj >= maxDist) continue;
    if (abs(proj - shellD) > cell * 0.72) continue;

    // 微尘略带随机倾角的细长软絮，半径仅 0.8~1.7 px，柔光半透明不抢戏。
    float ang = h * 6.28318;
    float ca = cos(ang), sa = sin(ang);
    vec3 perp = toP - rdENU * proj;
    float u = dot(perp, camRight);
    float v = dot(perp, camUp);
    vec2 rotP = vec2(ca * u - sa * v, sa * u + ca * v);
    float worldPerPx = proj * 2.0 / vpH;
    float rad = mix(0.85, 1.65, fract(h * 37.1)) * worldPerPx;
    float elong = mix(1.0, 1.65, fract(h * 71.3));
    float dNorm = length(vec2(rotP.x / max(rad * elong, 1e-5), rotP.y / max(rad, 1e-5)));
    if (dNorm >= 1.0) continue;

    float softFleck = pow(1.0 - dNorm, 1.8);
    float twinkle = 0.65 + 0.35 * sin(t * (0.9 + 1.5 * fract(h * 29.0)) + h * 83.0);
    // 微尘随迎光与深度柔和闪光，在暗水里保持低对比幽蓝青灰而非死白。
    float forwardLit = 0.32 + 0.68 * pow(max(dot(rdENU, lightDir), 0.0), 2.5);
    vec3 trans = exp(-kExt * proj * 0.80);
    vec3 moteCol = mix(vec3(0.32, 0.62, 0.74), vec3(0.76, 0.94, 0.98), forwardLit * sunDay);
    body += trans * moteCol * softFleck * twinkle * (0.20 * u_snow * mix(1.0, 0.55, fi / 2.0));
  }
}

// —— 破水瞬间镜头水膜 ——
// 罩在镜头上的片状薄水膜：斑块覆盖集中在水线上方一条带内、随时间整体下移，
// 返回 (覆盖率α, 折射扭曲x, 折射扭曲y)。扭曲幅度 ≤0.01uv——与弯液面折射同量级
// （弯液面 0.008uv 已实拍验证安全；旧折射小窗的大位移采样是红珠事故同类风险）。
vec3 uwFilm(vec2 uv, float lineY) {
  if (u_lensDrops <= 0.002) return vec3(0.0);
  float band = exp(-((uv.y - lineY - 0.10) / 0.30) * ((uv.y - lineY - 0.10) / 0.30));
  if (band <= 0.01) return vec3(0.0);
  vec2 q = uv * vec2(6.0, 9.0) + vec2(0.0, -u_time * 0.05);
  vec3 n = uwNoise2D(q);
  vec2 q2 = uv * vec2(13.0, 19.0) + vec2(4.7, -u_time * 0.08);
  vec3 n2 = uwNoise2D(q2);
  float cov = smoothstep(0.42, 0.72, n.x * 0.65 + n2.x * 0.35);
  return vec3(cov * band * 0.55, n.yz * 0.006 + n2.yz * 0.004) * u_lensDrops;
}

// —— 镜头水滴（破水瞬间）——
// 刚钻出水面时半球罩露气一侧挂着的水珠：按视口宽高比校正为正圆，避免宽屏拉扁成椭圆气泡。
vec4 uwLensDroplets(vec2 uv) {
  if (u_lensDrops <= 0.002) return vec4(0.0);
  float drop = 0.0;
  vec3 col = vec3(0.0);

  // 按视口宽高比校正网格尺度，保证水滴为自然正圆而非扁椭圆
  float aspect = czm_viewport.z / max(czm_viewport.w, 1.0);
  vec2 gs = vec2(8.0 * aspect, 8.0);
  vec2 g = uv * gs;
  vec2 cid = floor(g);
  vec2 cf = fract(g);
  float h0 = uwHash2(cid + vec2(7.31, 2.17));
  float h1 = uwHash2(cid + vec2(3.53, 9.11));
  float h2 = uwHash2(cid + vec2(1.79, 5.43));
  if (h2 > 0.66) {
    vec2 c = vec2(0.25 + 0.5 * h0, 0.25 + 0.5 * h1);
    float rr = mix(0.20, 0.46, h0 * h1);
    vec2 d = (cf - c) / rr;                                        // 单位圆盘坐标
    float dn = length(d);
    if (dn < 1.0) {
      // 珠体＝纯加性亮珠：左上镜面高光 + 右下聚光斑 + 缘边细亮圈 + 珠膜微亮底。
      // 不再采样背景做折射小窗：折射窗在弯液面过渡带与水体合成叠出暗红斑（实拍否决），
      // 加性亮珠在任何背景上都读作「镜头上的水珠」，且结构上不可能压暗或偏色。
      float spec = pow(max(0.0, 1.0 - length(d - vec2(-0.40, 0.42)) * 1.6), 6.0);   // 左上高光
      float caustic = pow(max(0.0, 1.0 - length(d - vec2(0.28, -0.30)) * 2.0), 8.0); // 右下聚光斑
      float rimLine = smoothstep(0.93, 0.98, dn) * (1.0 - smoothstep(0.98, 1.0, dn)); // 细玻璃亮圈
      float film = (1.0 - dn) * 0.14;                                                 // 珠膜微亮底
      col = vec3(1.0, 0.99, 0.95) * spec * 1.2 + vec3(0.85, 0.95, 1.0) * caustic * 0.6
            + vec3(0.9, 0.98, 1.0) * rimLine * 0.55 + vec3(0.75, 0.88, 0.95) * film;
      // 滑珠拖尾：水膜从珠底随时间向下滑（破水瞬间的水流感），头亮尾淡、横向窄条
      float runPos = -fract(u_time * 0.15 + h2 * 7.31) * 1.6;                         // 拖尾头位置（负＝珠下方）
      float dy = cf.y - c.y;
      float dHead = dy - runPos;
      float trailLen = 0.55 + 0.55 * h1;
      float t01 = clamp(-dHead / trailLen, 0.0, 1.0);                                 // 0＝头 1＝尾
      float trail = step(dy, 0.0) * step(-trailLen, dHead) * step(dHead, 0.0)
                  * (1.0 - t01) * (1.0 - smoothstep(0.03, 0.12, abs(cf.x - c.x)));
      col += vec3(0.72, 0.86, 0.94) * trail * 0.35;
      drop = max(drop, trail * 0.5);
      drop = max(drop, 1.0 - smoothstep(0.92, 1.0, dn));
    }
  }

  // 飞溅微滴：高频小亮点（破水那一下的细雾）
  vec2 ms = uv * vec2(17.0, 26.0);
  vec2 mid = floor(ms);
  vec2 mf = fract(ms);
  float mh = uwHash2(mid + vec2(13.7, 29.3));
  if (mh > 0.94) {
    vec2 mc = vec2(uwHash2(mid + vec2(4.1, 8.8)), uwHash2(mid + vec2(6.6, 1.9))) * 0.6 + 0.2;
    float md = length(mf - mc) * 3.2;
    float speck = 1.0 - smoothstep(0.35, 1.0, md);
    drop = max(drop, speck * 0.55);
    col += vec3(0.92, 0.97, 1.0) * speck * 0.55;
  }
  return vec4(col, clamp(drop, 0.0, 1.0) * u_lensDrops);
}

// 查询沿视线位置相对网格波面的有符号高度；不把着色法线细纹误作几何位移。
float uwSurfaceClearance(vec3 rd, float s) {
  vec2 p = u_cameraWaterXY + rd.xy * s * u_waveSxy;
  vec4 w = waterSurface(p, u_waveFocus, u_waveTime, u_waveScale);
  float height = w.x + fftHeightRaw(p) * w.w * u_waveScale;
  return u_camRelZ + rd.z * s - height;
}

// 累计水程，同时保留湿镜头到第一次出水的位置；未出水时返回远哨值。
// 将二分精化移至外层循环之后并使用动态循环上限，防止 Windows D3D11/FXC 将嵌套水波求交展开 120 份导致 15 秒编译冻屏。
float uwWetPath(vec3 rd, float limit, out float firstExit) {
  float wet = 0.0, prev = 0.0, a = uwSurfaceClearance(rd, 0.0);
  bool eyeWet = a < 0.0;
  bool foundExit = false;
  float exitLo = 0.0, exitHi = 0.0, exitClo = 0.0, exitChi = 0.0;
  firstExit = -1.0;
  const float MAX_RANGE = 260.0;
  int wetSteps = limit > 0.0 ? uwDynCap(12) : 0;
  for (int i = 1; i <= wetSteps; ++i) {
    float f = float(i) / 12.0;
    float s = min(MAX_RANGE * f * f * f, limit);
    if (s <= prev + 1e-5) break;
    float b = uwSurfaceClearance(rd, s);
    float portion = a < 0.0 ? 1.0 : 0.0;
    if ((a < 0.0) != (b < 0.0)) {
      portion = max(-min(a, b), 0.0) / max(abs(a - b), 1e-7);
      if (eyeWet && !foundExit && a < 0.0 && b >= 0.0) {
        foundExit = true;
        exitLo = prev;
        exitHi = s;
        exitClo = a;
        exitChi = b;
      }
    }
    wet += (s - prev) * portion;
    prev = s;
    a = b;
    if (s >= limit - 1e-5) break;
  }
  // 首次出水交点移出外层循环后仅做 1 次 4 步二分精化（误差仍达亚毫米级，FXC 展开体量直降 90%）。
  int biSteps = foundExit ? uwDynCap(4) : 0;
  for (int bi = 0; bi < biSteps; ++bi) {
    float mid = 0.5 * (exitLo + exitHi);
    float cm = uwSurfaceClearance(rd, mid);
    if (cm < 0.0) { exitLo = mid; exitClo = cm; } else { exitHi = mid; exitChi = cm; }
  }
  if (foundExit) {
    firstExit = mix(exitLo, exitHi, clamp(-exitClo / max(exitChi - exitClo, 1e-6), 0.0, 1.0));
  } else {
    firstExit = 1.0e20;
  }
  return wet;
}

void main() {
  vec2 uv = v_textureCoordinates;
  // 沿原始投影视线合成，保持直管轮廓和由深度导数重建的海床法线稳定。
  float fullSub = 1.0 - smoothstep(-0.52, -0.22, u_camRelZ);
  vec2 sceneUV = uv;
  vec3 rd = uwRayDir(sceneUV);
  vec3 sun = normalize(czm_sunDirectionWC);

  // 转换至站点局部 ENU 坐标系（米制：X 东、Y 北、Z 上）
  vec3 roWC = czm_viewerPositionWC - u_origin;
  vec3 roENU = vec3(dot(roWC, u_eastWC), dot(roWC, u_northWC), dot(roWC, u_upWC));
  vec3 rdENU = normalize(vec3(dot(rd, u_eastWC), dot(rd, u_northWC), dot(rd, u_upWC)));
  vec3 sunENU = normalize(vec3(dot(sun, u_eastWC), dot(sun, u_northWC), dot(sun, u_upWC)));

  // —— 逐像素水面弯液面（Meniscus）过渡 ——
  // 在相机前方 0.55m 虚拟镜头面与动态波浪求相对高度，使相机入水/出水时波浪水线柔和起伏扫过屏幕。
  float lensDist = 0.55;
  float lensRelZ = uwSurfaceClearance(rdENU, lensDist) - u_lineShift;
  float rimWidth = max(fwidth(lensRelZ), 0.0007);
  float stageFade = 1.0 - smoothstep(0.32, 0.62, u_camRelZ);
  float lensWet = 1.0 - smoothstep(-rimWidth, rimWidth, lensRelZ);
  float wetGate = mix(lensWet, 1.0, fullSub);
  float subMask = wetGate * stageFade;
  float shoreline = smoothstep(-1.5, -0.6, u_camRelZ);
  float dist = uwSceneDistance(sceneUV);
  float wetPath = 0.0;
  float firstExit = 1.0e20;
  if (shoreline > 0.0) {
    wetPath = uwWetPath(rdENU, min(dist, 260.0), firstExit);
    // 只有镜头本身浸水（wetGate > 0）才进入水下光学；露气镜头俯看海面由水面网格直接渲染真实倒影。
    subMask = mix(subMask, wetGate * smoothstep(0.0, 0.85, wetPath) * stageFade, shoreline);
    if (firstExit < dist) subMask = max(subMask, lensWet * shoreline * stageFade);
  }
  float mr = lensRelZ / rimWidth;
  float meniscus = 0.16 * exp(-(mr * mr)) * stageFade * (1.0 - fullSub);
  float mrDark = mr + 1.0;
  float meniscusShade = exp(-(mrDark * mrDark)) * stageFade * (1.0 - fullSub);

  // 镜头水滴：只留在露气半屏（(1-subMask) 加权），破水档 u_lensDrops>0 才有。
  // 先于早退分支算好，保证水线以上的空气侧也能挂珠（那侧 subMask≈0 会直接早退）。
  vec4 drops = uwLensDroplets(uv);
  // 水珠挂低：越靠近水线越密，往天空方向渐疏（珠受重力下滑）
  float lineY = 0.5 + 0.5 * clamp((u_lineShift - u_camRelZ) / 0.55, 0.0, 0.9) / 0.577; // 水线在屏幕 y（uv 向上）
  float hang = exp(-((uv.y - lineY - 0.09) / 0.18) * ((uv.y - lineY - 0.09) / 0.18));
  // 硬门露气侧：弯液面过渡带（subMask 0.02~0.30）不留珠膜/水珠——与水体合成会叠色；
  // hang 地板压到 0.05：珠膜贴水线，天空侧收干净（真实破水画面水不挂满天）
  float vis = (1.0 - lensWet) * (1.0 - fullSub) * stageFade * mix(0.05, 1.0, hang);
  float dropVis = drops.a * vis;
  // 水膜：水线上方的斑块状薄水膜（覆盖率 α ＋ 小范围折射扭曲），与珠共用露气门
  vec3 film = uwFilm(uv, lineY) * vis;

  // 弯液面处微小折射扭曲；纯水上像素直接原样输出（除非有镜头水珠）
  vec2 colorUV = sceneUV;
  if (meniscus > 0.001) {
    vec2 rimUV = clamp(sceneUV + vec2(0.0, meniscus * 0.008 * sign(lensRelZ)), 0.001, 0.999);
    if (abs(uwSceneDistance(rimUV) - dist) < max(0.3, dist * 0.05)) colorUV = rimUV;
  }
  // 薄水层折射已有场景颜色。仅湿镜头像素生效，避免露气俯看水面产生多余折射扭曲。
  if (shoreline > 0.0 && wetGate > 0.001 && wetPath > 0.001 && wetPath < min(dist, 260.0) - 0.001) {
    vec2 p = u_cameraWaterXY + rdENU.xy * lensDist * u_waveSxy;
    vec2 slope = waterSurface(p, u_waveFocus, u_waveTime, u_waveScale).yz;
    vec3 eyeSlope = czm_viewRotation * (u_eastWC * slope.x + u_northWC * slope.y);
    vec2 refrUV = clamp(colorUV + clamp(eyeSlope.xy, -0.3, 0.3) * 0.025
      * shoreline * smoothstep(0.0, 0.7, wetPath), 0.001, 0.999);
    if (abs(uwSceneDistance(refrUV) - dist) < max(0.3, dist * 0.05)) colorUV = refrUV;
  }
  vec4 origTex = texture(colorTexture, colorUV);
  // 水膜折射背景：扭曲 ≤0.01uv（与弯液面折射同量级，实拍验证安全）；分支外无条件采样
  vec3 filmCol = texture(colorTexture, clamp(uv + film.yz, vec2(0.002), vec2(0.998))).rgb;
  if (subMask <= 0.001 && meniscus <= 0.001) {
    // 纯水上像素：水膜替换式折射（膜内背景轻微扭曲+散射提亮）叠加性亮珠
    vec3 tinted = filmCol * vec3(0.97, 1.0, 1.03) + vec3(0.04, 0.07, 0.08);
    vec3 airCol = mix(origTex.rgb, tinted, clamp(film.x, 0.0, 1.0)) + drops.rgb * dropVis;
    out_FragColor = vec4(airCol, origTex.a);
    return;
  }

  float effDepth = u_depth;

  // 计算仰视视线与动态水面的交点距离 tSurf
  bool hitWaterSurface = false;
  float tSurf = 1.0e6;
  float underSideBlend = (1.0 - smoothstep(-0.26, 0.04, u_camRelZ)) * (1.0 - shoreline);
  if (firstExit < dist && lensWet > 0.0) {
    tSurf = firstExit;
    hitWaterSurface = true;
    // 已确认交点时由镜头湿侧决定覆盖；求交算法的过渡权重不是第二层透明度。
    underSideBlend = max(fullSub, lensWet);
  } else if (rdENU.z > 0.0008 && effDepth > 0.02 && underSideBlend > 0.001) {
    // 两次求根迭代贴合同源波高面：仅采高程避免重复内联完整波浪法线着色，窗缘轮廓与网格几何完全一致。
    float tCur = effDepth / rdENU.z;
    int rootN = uwDynCap(2);
    for (int wi = 0; wi < rootN; wi++) {
      vec2 sp = roENU.xy + rdENU.xy * min(tCur, 300.0);
      float whi = uwSurfaceHeightOnly(sp, u_time);
      tCur = max((effDepth + whi) / rdENU.z, 0.08);
    }
    tSurf = tCur;
    if (tSurf < dist) {
      hitWaterSurface = true;
    }
  }

  float rayLen = min(hitWaterSurface ? tSurf : dist, 260.0);
  rayLen = mix(rayLen, wetPath, shoreline);
  // 首次出水命中浪底时，相机的连续水程精确等于亚毫米二分求得的 tSurf，避免远方二次穿波导致水平条带。
  if (hitWaterSurface && firstExit < dist) rayLen = min(tSurf, 260.0);
  // demo snorkelLight 同构：太阳方向向天顶收拢的水下主光向
  vec3 light = normalize(vec3(sunENU.x * 0.76, sunENU.y * 0.66, 0.71 + sunENU.z * 0.28));
  vec3 kExt = uwKExt();
  // 近景 2–12 m 保留阳光直射下的自然温暖色与深邃暗部，中远景按完整 Beer-Lambert 消光平滑融进深海蓝雾。
  vec3 effectiveExt = kExt * mix(vec3(0.46, 0.78, 0.88), vec3(1.0), smoothstep(2.0, 14.0, rayLen));
  vec3 transmittance = exp(-effectiveExt * rayLen);
  vec3 scatter = uwInScatter(rdENU, rayLen, sunENU) * u_murk * smoothstep(0.6, 5.5, rayLen);

  // 轻微体积浓淡起伏，增加深海空间呼吸感
  vec3 volPt = rdENU * min(rayLen * 0.45, 65.0) + vec3(u_time * 0.05, -u_time * 0.03, u_time * 0.04);
  float volMod = mix(0.92, 1.08, uwNoise2(volPt.xy * 0.85 + volPt.z * 0.45));

  // 将场景 sRGB 解码到物理线性空间，与线性水体吸收、线性焦散、线性水面底面及线性体积光柱统一计算，
  // 最终仅做一次 ACES + sRGB 编码，彻底根除旧版二次伽马编码造成的整屏“雾蒙蒙”洗白感。
  vec3 origLin = pow(max(origTex.rgb, vec3(0.0)), vec3(2.2));
  vec3 baseCol = origLin;
  if (hitWaterSurface) {
    float objectThrough = (dist < 5.0e4 && dist > tSurf + 0.05) ? 1.0 : 0.0;
    vec2 pHit = roENU.xy + rdENU.xy * tSurf;
    float detailK = 1.0 - smoothstep(6.0, 52.0, tSurf);
    vec3 wHit = uwSurfaceWave(pHit, u_time, detailK);
    vec3 objSample = origTex.rgb;
    if (objectThrough > 0.5) {
      vec2 wSlope = wHit.yz;
      vec3 eyeSlp = czm_viewRotation * (u_eastWC * wSlope.x + u_northWC * wSlope.y);
      vec2 refrObjUV = clamp(colorUV + clamp(eyeSlp.xy, -0.35, 0.35) * 0.022, 0.002, 0.998);
      if (uwSceneDistance(refrObjUV) > tSurf + 0.05 && uwSceneDistance(refrObjUV) < 5.0e4) {
        objSample = texture(colorTexture, refrObjUV).rgb;
      }
    }
    vec3 surfCol = uwWaterUnderside(rdENU, roENU, sunENU, tSurf, u_time, wHit, detailK, objSample, objectThrough);
    baseCol = mix(origLin, surfCol, underSideBlend);
  } else if (dist < 5.0e4 && (shoreline == 0.0 || uwSurfaceClearance(rdENU, dist) < 0.0)) {
    // 线性空间乘性 RGB 微色散焦散：亮网清透耀眼、暗槽扎实深邃
    baseCol *= uwSeabedCausticsGain(roENU, rdENU, sunENU, dist, effDepth, u_time);
  }

  // 主水体线性合成：清澈前中景保留实体色彩与暗部对比，远景平滑溶入深邃高饱和海洋蓝。
  vec3 deep = uwDeepBlue(rdENU, light);
  deep += vec3(0.006, 0.042, 0.068) * exp(-0.055 * u_depth)
        * smoothstep(-0.06, 0.30, sunENU.z) * smoothstep(-0.85, 0.12, rdENU.z);
  vec3 body = mix(deep, baseCol, transmittance) + scatter * volMod * 0.42;

  // 体积阳光光柱（线性叠加于深海蓝底与清澈中景之上，明暗反差强烈通透）
  body += uwLightShafts(roENU, rdENU, sunENU, rayLen, u_time) * 0.72;

  // 真实物理折射上升气泡（空心玻璃环 + 太阳镜面高光）与半透明悬浮微尘
  uwApplyBubblesAndSnow(body, roENU, rdENU, sunENU, rayLen, u_time);

  // 极浅水下轻微折射波动（< 12m）
  float shallow = 1.0 - smoothstep(1.0, 14.0, effDepth);
  float shim = sin(uv.y * 42.0 + u_time * 1.1 + sin(uv.x * 9.0 + u_time * 0.6) * 1.2);
  body *= 1.0 + shim * 0.010 * shallow;

  // 柔和暗角增强沉浸感
  vec2 q = uv - 0.5;
  float vig = mix(0.28, 0.44, fullSub);
  body *= 1.0 - vig * dot(q, q);

  // 统一线性曝光 → ACES Filmic 色调映射 → 单次 sRGB 编码（杜绝二次提亮洗白）
  body = uwEncodeLinear(body * u_exposure * 1.08);

  // 8bit 去色带抖动
  float dith = uwIgn(gl_FragCoord.xy + fract(u_time) * 37.0) - 0.5;
  body = clamp(body + dith / 255.0, 0.0, 1.0);

  // 弯液面水线合成：水上保持原景、水下呈现完整光学水体，交界处下缘微暗折射带 + 上缘液态亮边
  vec3 finalRgb = mix(origTex.rgb, body, subMask);
  finalRgb *= 1.0 - meniscusShade * 0.28;
  finalRgb += vec3(0.46, 0.86, 0.96) * meniscus * 0.46;
  // 过渡带的露气一侧仍挂镜头水珠（加性亮珠；水线纯上侧走上面的早退分支）
  finalRgb += drops.rgb * dropVis;

  out_FragColor = vec4(finalRgb, origTex.a);
}
`;

/** 滩面场景高程查询（已乘纵向放大）；null＝该点滩面未就绪。 */
export type BedElevAt = (lon: number, lat: number) => number | null;

/** 天空环境贴图提供器（用于水下斯涅尔窗折射实时天空与云层）。 */
export type SkyEnvGetter = () => SkyEnvironmentSource | undefined;

/** 与水面网格同源的波场快照：同一张法线纹理、同一个波场时钟与焦点。 */
export interface SurfaceWaveSource {
  /** 网格正在采样的法线纹理（fft.texOut；烘焙降级时 refreshBaked 写进同一张，永不换绑）。 */
  tex: unknown | null;
  /** 低通后实空间高度纹理（fft.texH）：顶点位移与窗缘求根共用；无 FFT 句柄时随源为 null。 */
  texH: unknown | null;
  tile: number;
  fftOn: number;
  /** 谱顶点位移门控（0/1，与网格材质 u_fftDisp 同值）。 */
  fftDisp: number;
  time: number;
  scale: number;
  focusX: number;
  focusY: number;
}
export type WaveSourceGetter = () => SurfaceWaveSource | null;

/** 水下光学可调参数（水抽屉「水下」组 + __hs.underwaterFx 共用同一份口径）。 */
export interface UnderwaterTunables {
  /** σ 总倍率＝能见度旋钮，越大越浑（0.45＝近岸清澈碧水） */
  abs: number;
  /** 内散射强度倍数：水体自发光亮度 */
  murk: number;
  /** 收尾曝光 */
  exposure: number;
  /** 光柱强度，0＝关 */
  shafts: number;
  /** 海底焦散增益强度：0＝关，1＝demo 全量锐焦散网 */
  caustics: number;
  /** 悬浮颗粒强度 */
  snow: number;
  /** 水体色：开洋蔚蓝 → 近岸碧青 → 河口浑水 */
  tint: [number, number, number];
  /** 镜头水滴强度：破水瞬间露气半屏挂珠+飞溅微滴，0＝关。默认 0。 */
  lensDrops: number;
  /** 水线画面抬升（米）：相机保持贴水面，只把水上/水下分界线往上推＝破水构图。默认 0＝居中。 */
  lineShift: number;
  /** 水→空折射率（默认 1.333＝物理 48.6° 斯涅尔窗；调小可撑大仰视天窗开度）。 */
  eta: number;
  /** 水下仰视浪底波纹强度倍率（默认 1.0）。 */
  surfaceRipple: number;
  /** 斯涅尔窗内折射天空亮度倍率（默认 1.18）。 */
  skyGain: number;
  /** 斯涅尔窗外全内反射波纹对比度（默认 1.0）。 */
  tirContrast: number;
}

/**
 * 创建水下后处理阶段与相机水下碰撞护栏。
 * 返回调参 API（getParams/setParams/isUnderwater/getUnderwaterFactor）及清理函数 dispose。
 *
 * @param viewer     Cesium Viewer 实例
 * @param isSeaOn    水面图层是否开启
 * @param waterZ     实时水面高程（场景米）
 * @param bedElevAt  滩面高程查询函数（用于水下相机防穿地）
 * @param getSkyEnv  可选的天空半球环境图读取函数（用于斯涅尔窗折射）
 */
export function addUnderwaterFX(
  viewer: Cesium.Viewer,
  isSeaOn: () => boolean,
  waterZ: () => number,
  bedElevAt?: BedElevAt,
  getSkyEnv?: SkyEnvGetter,
  getWave?: WaveSourceGetter,
  site?: { lon: number; lat: number },
  bounds?: { west: number; east: number; south: number; north: number },
  getReflectionBed?: () => { tex: unknown; rect: Cesium.Cartesian4; range: Cesium.Cartesian2; scale: number } | null,
  getShaftOccluder?: () => Cesium.Matrix4 | null,
) {
  if (!site) throw new Error("addUnderwaterFX 需要站点经纬度");
  if (!bounds) throw new Error("addUnderwaterFX 需要水下边界");
  const scene = viewer.scene;
  const sitePos = Cesium.Cartesian3.fromDegrees(site.lon, site.lat, 0.0, Cesium.Ellipsoid.WGS84, new Cesium.Cartesian3());
  const upWC = Cesium.Cartesian3.normalize(sitePos, new Cesium.Cartesian3());
  const zAxis = new Cesium.Cartesian3(0, 0, 1);
  const eastWC = Cesium.Cartesian3.normalize(Cesium.Cartesian3.cross(zAxis, upWC, new Cesium.Cartesian3()), new Cesium.Cartesian3());
  const northWC = Cesium.Cartesian3.normalize(Cesium.Cartesian3.cross(upWC, eastWC, new Cesium.Cartesian3()), new Cesium.Cartesian3());

  const defaultTexture = (scene as unknown as { context?: { defaultTexture?: unknown } }).context?.defaultTexture;
  let reflectionBed: ReturnType<NonNullable<typeof getReflectionBed>> = null;
  const shadowEye = new Cesium.Cartesian3();
  const shadowBasis = Cesium.Matrix3.clone(Cesium.Matrix3.IDENTITY);
  let shadowActive = 0;

  // 默认值对标清澈透亮近岸海域观感（更高水下能见度、浅水碧青焦散 + 深处蔚蓝水体 + 明亮斯涅尔窗），
  // 所有数值落在水抽屉滑杆范围内，用户可随时向浑水或极清模式微调。
  const P: UnderwaterTunables = {
    abs: 0.30,
    murk: 0.60,
    exposure: 1.18,
    shafts: 4.0,
    caustics: 1,
    snow: 0.72,
    tint: [0.04, 0.42, 0.66],
    lensDrops: 0,
    lineShift: 0,
    eta: 1.16,
    surfaceRipple: 1.0,
    skyGain: 1.38,
    tirContrast: 1.0,
  };
  let tintVec = new Cesium.Cartesian3(P.tint[0], P.tint[1], P.tint[2]);

  /** 检查实时天空环境贴图是否有效且未被释放，避免向 WebGL 绑定已销毁纹理。 */
  const resolveSkyEnvTexture = () => {
    const env = getSkyEnv?.();
    const tex = env?.ready ? (env.texture as { isDestroyed?: () => boolean } | undefined) : undefined;
    if (tex && !tex.isDestroyed?.()) return tex;
    return defaultTexture;
  };

  // —— 同源波场坐标换算（2026-12-05）——
  // 网格片元的 p 帧 = waterMeters 平面米（原点 WATER_RECT 西南角）；本 shader 只有站点 ENU 米。
  // p = u_waveOrigin + pEnu * u_waveSxy：origin＝站点的平面米，sxy＝两套米制的轴向比例
  //（经向：水面坐标用中心纬度换算的米/度，站点 ENU 用站点纬度，两者比例计入 u_waveSxy；纬向：110540 / 真实子午米≈110874）。
  const waveOriginPlanar = waterMeters(site.lon, site.lat);
  const meridPerDeg = 111132.954 - 559.822 * Math.cos((2 * site.lat * Math.PI) / 180);
  const waveOrigin = new Cesium.Cartesian2(waveOriginPlanar[0], waveOriginPlanar[1]);
  const waveSxy = new Cesium.Cartesian2(waterMetersPerDegLon() / metersPerDegLon(site.lat), M_PER_DEG_LAT / meridPerDeg);
  /** 水面网格正在采样的同一张法线纹理（fft.texOut，稳定不换绑）；无网格源时落程序化回退。 */
  const resolveWaveTex = () => {
    const src = getWave?.();
    const tex = src?.tex as { isDestroyed?: () => boolean } | undefined | null;
    return src && tex && !tex.isDestroyed?.() ? src : null;
  };
  /** 焦散光场（阶段六）：在 stage 之后创建，uniform getter 通过闭包引用。 */
  let causticField: ReturnType<typeof attachCausticField> = null;
  // 太阳方向 ENU（与 skySystem 同源 Simon1994）；scratch 复用避免每帧分配。
  const sunScratch = new Cesium.Cartesian3();
  const sunMat = new Cesium.Matrix3();
  const sunFixed = new Cesium.Cartesian3();
  const sunENU = new Cesium.Cartesian3();
  const getSunENU = () => {
    const time = viewer.clock.currentTime;
    const sunPos = Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(time, sunScratch);
    const rot = Cesium.Transforms.computeTemeToPseudoFixedMatrix(time, sunMat);
    Cesium.Matrix3.multiplyByVector(rot, sunPos, sunFixed);
    Cesium.Cartesian3.normalize(sunFixed, sunFixed);
    sunENU.x = Cesium.Cartesian3.dot(sunFixed, eastWC);
    sunENU.y = Cesium.Cartesian3.dot(sunFixed, northWC);
    sunENU.z = Cesium.Cartesian3.dot(sunFixed, upWC);
    return sunENU;
  };

  /** 水下镜头必须读取已经画好天空的场景色，否则天空会在湿像素上补画地平线。 */
  const appendStage = () => scene.postProcessStages.add(
    new Cesium.PostProcessStage({
      fragmentShader: UNDERWATER_SOURCE,
      uniforms: {
        u_time: 0,
        u_depth: 0,
        u_camRelZ: 10,
        u_uwFactor: 0,
        u_murk: () => P.murk,
        u_shafts: () => P.shafts,
        u_shadowActive: () => shadowActive,
        u_shadowEye: () => shadowEye,
        u_worldToShadow: () => shadowBasis,
        u_abs: () => P.abs,
        u_causticsAmt: () => P.caustics,
        u_caustics: () => (causticField ? (causticField.texture as unknown) : defaultTexture),
        u_causticsOn: () => (causticField && causticField.ready ? 1.0 : 0.0),
        u_tint: () => tintVec,
        u_eta: () => P.eta,
        u_surfaceRipple: () => P.surfaceRipple,
        u_skyGain: () => P.skyGain,
        u_tirContrast: () => P.tirContrast,
        u_exposure: () => P.exposure,
        u_snow: () => P.snow,
        u_cameraWaterXY: new Cesium.Cartesian2(),
        u_reflectBed: () => reflectionBed?.tex ?? defaultTexture,
        u_bedRect: () => reflectionBed?.rect ?? Cesium.Cartesian4.ZERO,
        u_bedRange: () => reflectionBed?.range ?? Cesium.Cartesian2.ZERO,
        u_bedScale: () => reflectionBed?.scale ?? 0,
        u_lensDrops: () => P.lensDrops,
        u_lineShift: () => P.lineShift,
        u_seaZ: waterZ,
        u_upWC: upWC,
        u_eastWC: eastWC,
        u_northWC: northWC,
        u_origin: sitePos,
        u_skyEnv: resolveSkyEnvTexture,
        u_skyEnvOn: () => (resolveSkyEnvTexture() !== defaultTexture ? 1.0 : 0.0),
        // 同源波场：与水面网格共用纹理/时钟/焦点；拿不到源时 u_hasWave=0 走程序化回退。
        u_nm: () => (resolveWaveTex()?.tex as unknown) ?? defaultTexture,
        u_texH: () => (resolveWaveTex()?.texH as unknown) ?? defaultTexture,
        u_fftDisp: () => resolveWaveTex()?.fftDisp ?? 0,
        u_hasWave: () => (resolveWaveTex() ? 1.0 : 0.0),
        u_fftOn: () => resolveWaveTex()?.fftOn ?? 0,
        u_normalTile: () => resolveWaveTex()?.tile ?? 512,
        u_waveTime: () => resolveWaveTex()?.time ?? 0,
        u_waveScale: () => resolveWaveTex()?.scale ?? 1,
        u_waveOrigin: waveOrigin,
        u_waveSxy: waveSxy,
        u_waveFocus: () => {
          const s = resolveWaveTex();
          return s ? new Cesium.Cartesian2(s.focusX, s.focusY) : waveOrigin;
        },
      },
    }),
  );
  const lens = followBackground(
    () => {
      const stages = scene.postProcessStages;
      for (let i = 0; i < stages.length; i++) {
        const candidate = stages.get(i);
        if (candidate.name === "dredge3d_sky") return candidate;
      }
      return undefined;
    },
    appendStage,
    stage => scene.postProcessStages.remove(stage),
  );
  lens.current.enabled = false;

  /** 正式调参 API：水抽屉经 water.ts 门面调用，旧控制台名全部保留。 */
  const api = {
    getParams: (): UnderwaterTunables => ({ ...P, tint: [...P.tint] as [number, number, number] }),
    setParams(patch: Partial<UnderwaterTunables>) {
      Object.assign(P, patch);
      if (patch.tint) tintVec = new Cesium.Cartesian3(P.tint[0], P.tint[1], P.tint[2]);
    },
    isUnderwater: () => isUnderwater(),
    getUnderwaterFactor: () => getUnderwaterFactor(),
  };
  debugHook("underwaterFx", {
    ...api,
    /** 调浑浊度：1＝标准内散射强度，越小越通透。 */
    setMurk: (v: number) => api.setParams({ murk: v }),
    get murk() { return P.murk; },
    /** 光柱强度：0＝关。 */
    setRayStrength: (v: number) => api.setParams({ shafts: v }),
    get rayStrength() { return P.shafts; },
    /** 水体档位：abs＝系数倍率（越小越清），tint＝水体色。 */
    setWater: (abs: number, tint: [number, number, number]) => api.setParams({ abs, tint }),
    /** 悬浮颗粒强度。 */
    setSnow: (v: number) => api.setParams({ snow: v }),
    /** 收尾曝光。 */
    setExposure: (v: number) => api.setParams({ exposure: v }),
    get exposure() { return P.exposure; },
    get stage() { return lens.current; },
  });

  let anchorLon = site.lon;
  let anchorLat = site.lat;
  /** 就地重锚水下局部 ENU 原点与波场换算坐标：确保崇明岛、海南岛等外部海域原地潜入水下时天顶与波面精确对齐。 */
  const syncUnderwaterAnchor = (lon: number, lat: number): void => {
    if (Math.abs(lon - anchorLon) < 0.05 && Math.abs(lat - anchorLat) < 0.05) return;
    anchorLon = lon;
    anchorLat = lat;
    Cesium.Cartesian3.fromDegrees(lon, lat, 0, Cesium.Ellipsoid.WGS84, sitePos);
    Cesium.Cartesian3.normalize(sitePos, upWC);
    Cesium.Cartesian3.cross(zAxis, upWC, eastWC);
    Cesium.Cartesian3.normalize(eastWC, eastWC);
    Cesium.Cartesian3.cross(upWC, eastWC, northWC);
    Cesium.Cartesian3.normalize(northWC, northWC);
    const [ox, oy] = waterMeters(lon, lat);
    waveOrigin.x = ox;
    waveOrigin.y = oy;
    const mDeg = 111132.954 - 559.822 * Math.cos((2 * lat * Math.PI) / 180);
    waveSxy.x = waterMetersPerDegLon() / metersPerDegLon(lat);
    waveSxy.y = M_PER_DEG_LAT / mDeg;
  };

  const t0 = performance.now();
  // 启动空闲后执行 1 帧无感预热（u_camRelZ=10 走纯水上早退分支，画面 100% 无变化），
  // 提前触发 ANGLE/D3D11 编译缓存水下着色器与焦散管线，消除首次点「水下」时的 1 秒+ 冻屏。
  let warmupStage: Cesium.PostProcessStage | Cesium.PostProcessStageComposite | null = null;
  let warmupPending = false;
  let warmupTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    warmupTimer = null;
    if (!lens.current.enabled) warmupPending = true;
  }, 200);
  const off = scene.preRender.addEventListener(() => {
    lens.sync();
    const stage = lens.current;
    const carto = viewer.camera.positionCartographic;
    let h = carto.height;
    const d = waterZ();
    const seaOn = isSeaOn();
    const on = seaOn && h < d - 0.15;
    updateUnderwaterState(h, seaOn ? d : null);
    const uwFactor = getUnderwaterFactor();

    // 水下相机三向限位：默认站点附近防止漂出作业带，外部海岸海域（如崇明岛/海南岛）允许原地潜入，同时始终防钻海底。
    const rawLon = Cesium.Math.toDegrees(carto.longitude);
    const rawLat = Cesium.Math.toDegrees(carto.latitude);
    const nearOrigin = rawLon >= bounds.west - 0.8 && rawLon <= bounds.east + 0.8
      && rawLat >= bounds.south - 0.8 && rawLat <= bounds.north + 0.8;
    if (on) {
      const lon = nearOrigin ? Math.min(Math.max(rawLon, bounds.west), bounds.east) : rawLon;
      const lat = nearOrigin ? Math.min(Math.max(rawLat, bounds.south), bounds.north) : rawLat;
      const bed = bedElevAt ? bedElevAt(lon, lat) : null;
      const bedClamp = bed !== null && h < bed + 0.8;
      if (bedClamp) h = bed + 0.8;
      if (bedClamp || lon !== rawLon || lat !== rawLat) {
        viewer.camera.position = Cesium.Cartesian3.fromDegrees(lon, lat, h);
      }
    }

    const active = seaOn && (isUnderwaterStageActive(h, d) || uwFactor > 0.001);
    const runWarmup = !active && warmupPending && warmupStage !== stage;
    if (runWarmup) {
      warmupPending = false;
      warmupStage = stage;
      stage.uniforms.u_camRelZ = 10;
      stage.uniforms.u_depth = 0;
      stage.uniforms.u_uwFactor = 0;
    }
    stage.enabled = active || runWarmup;
    if (active) {
      warmupStage = stage;
      const curCarto = viewer.camera.positionCartographic;
      const curLon = Cesium.Math.toDegrees(curCarto.longitude);
      const curLat = Cesium.Math.toDegrees(curCarto.latitude);
      if (nearOrigin) syncUnderwaterAnchor(site.lon, site.lat);
      else syncUnderwaterAnchor(curLon, curLat);
      reflectionBed = getReflectionBed?.() ?? null;
      const hull = getShaftOccluder?.();
      shadowActive = hull ? 1 : 0;
      if (hull) {
        // 相机平移在 CPU 双精度下完成，GPU 只转换短距离的光线向量。
        Cesium.Matrix4.multiplyByPoint(hull, viewer.camera.positionWC, shadowEye);
        Cesium.Matrix4.getMatrix3(hull, shadowBasis);
      }
      const [x, y] = waterMeters(curLon, curLat);
      Cesium.Cartesian2.fromElements(x, y, stage.uniforms.u_cameraWaterXY);
      stage.uniforms.u_time = (performance.now() - t0) * 0.001;
      stage.uniforms.u_camRelZ = h - d;
      stage.uniforms.u_depth = Math.max(Math.min(d - h, 300), 0);
      stage.uniforms.u_uwFactor = uwFactor;
    }
  });

  // 阶段六：焦散光场 pass（注册在 stage 更新监听之后，getActive 读到本帧 stage.enabled）。
  causticField = attachCausticField(scene, {
    getActive: () => lens.current.enabled,
    getTime: () => resolveWaveTex()?.time ?? 0,
    getSunENU,
  });

  return {
    ...api,
    /** 卸载水下后处理阶段并移除监听与调试挂钩。 */
    dispose() {
      if (warmupTimer !== null) {
        clearTimeout(warmupTimer);
        warmupTimer = null;
      }
      debugRelease("underwaterFx");
      off();
      causticField?.dispose();
      lens.dispose();
    },
  };
}
