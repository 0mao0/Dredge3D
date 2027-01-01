import * as Cesium from "cesium";
import { GLSL_MATH } from "./glslCommon";

export interface AtmosphereParams {
  /** 独立总开关：0 时散射 stage 原样透传，云 stage 照常叠加 */
  show: boolean;
  /** 散射曝光 */
  exposure: number;
  /** 地景雾霭强度 0..1（叠加到地景上的大气内散射占比） */
  hazeStrength: number;
  /** 太阳辐照强度 */
  sunIntensity: number;
  /** Rayleigh 系数倍率 */
  rayleighMul: number;
  /** Mie 系数倍率与方向性 */
  mieMul: number;
  mieG: number;
  /** Rayleigh 蓝色通道基础系数 */
  rayleighBlue: number;
  /** 天空像素主步进采样数 */
  primarySteps: number;
  /** 光线步进采样数 */
  lightSteps: number;
  /** 散射缓冲相对屏幕的比例：天空平滑，0.5~0.75 肉眼无差，帧时按平方降 */
  textureScale: number;
  /** 高空雾霭衰减（0..1）：机位越高越接近 0。250km 俯视时 250km 雾程的内散射会把影像糊成纯蓝，11-15 实证 */
  spaceFade?: number;
  /** 多重散射强度倍率（0=纯单次散射，1=默认物理近似） */
  multiScatter: number;
  /** 山岚/海雾高度指数雾强度（0..1） */
  heightFogDensity: number;
  /** 高度雾垂直标高（米，30..600） */
  heightFogFalloff: number;
  /** 屏幕空间地形太阳光立体布光强度（0..1） */
  terrainRelight: number;
  /** 地形程序化微细节与林冠/岩面合成强度（0..1） */
  terrainDetail: number;
  /** 相机真实海拔（米，运行态由 skySystem 每帧写入，不暴露面板）：高度雾按真实海拔而非地心距计算 */
  cameraHeight?: number;
  /** 相机在站点 ENU 平面上的双精度取模坐标（米，运行态由 skySystem 写入）：锁定程序化微细节防抖动 */
  cameraModEN?: [number, number];
  /** 站点 ENU 东向单位向量（ECEF，运行态写入） */
  enuEast?: [number, number, number];
  /** 站点 ENU 北向单位向量（ECEF，运行态写入） */
  enuNorth?: [number, number, number];
}

export const DEFAULT_ATMOSPHERE: AtmosphereParams = {
  show: true,
  exposure: 1.38,
  hazeStrength: 0.15,
  sunIntensity: 16.5,
  rayleighMul: 0.82,
  rayleighBlue: 22.8e-6,
  // 1.65→0.9（2026-12-05 明媚轮）：原值是按「无臭氧→地平线黄绿」配的白化补偿，
  // 臭氧项接管长波吸收后按原值会雾霾糊屏；气溶胶回到轻霾水平。
  mieMul: 0.9,
  mieG: 0.80,
  primarySteps: 16,
  lightSteps: 6,
  textureScale: 1.0,
  multiScatter: 1.0,
  heightFogDensity: 0.2,
  heightFogFalloff: 180,
  terrainRelight: 0.78,
  terrainDetail: 0.75,
};

const FS = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
in vec2 v_textureCoordinates;

uniform float uExposure;
uniform float uHazeStrength;
uniform float uPrimarySteps;
uniform float uLightSteps;
uniform float uShow;
uniform float uSpaceFade;
uniform float u_underwater;
uniform float uMultiScatter;
uniform float uHeightFogDensity;
uniform float uHeightFogFalloff;
uniform float uTerrainRelight;
uniform float uTerrainDetail;
uniform float uCameraHeight;
uniform vec2 uCamModEN;
uniform vec3 uEnuEast;
uniform vec3 uEnuNorth;

${GLSL_MATH}

// 地形微观程序化噪声及其解析梯度（返回 vec3(value, d/dx, d/dy)），用于林冠与岩壁微法线合成。
float terrainHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 terrainNoiseD(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = terrainHash(i);
  float b = terrainHash(i + vec2(1.0, 0.0));
  float c = terrainHash(i + vec2(0.0, 1.0));
  float d = terrainHash(i + vec2(1.0, 1.0));
  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;
  return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y,
              du * vec2(k1 + k3 * u.y, k2 + k3 * u.x));
}

void main() {
  vec2 uv = v_textureCoordinates;
  vec4 scene = texture(colorTexture, uv);
  float depth = texture(depthTexture, uv).r;

  // 相机没入水中：水下抬头看到的天空必须来自水面底面的斯涅尔窗（折射环境图），
  // 直绘天空会把整片底面镜面糊掉——按水下因子平滑混回原样场景，避免水线闪屏。
  if (uShow < 0.5) {
    out_FragColor = scene;
    return;
  }
  // 完全入水（因子≈1）：混合结果=原样场景，直接透传，省掉昂贵的散射 raymarch
  if (u_underwater >= 0.999) {
    out_FragColor = scene;
    return;
  }

  vec3 ro = czm_viewerPositionWC;
  vec3 rd = skyRayDir(uv);
  vec3 sun = normalize(czm_sunDirectionWC);

  // 天空判据不能看原始深度：log 深度下 250km 机位的地面片元深度也≈1，整屏被误判成天空（11-15 实证）。
  // 用深度反解真实距离：真天空＝远平面（≥1e8 m）；地面哪怕看到地平线也 ≤ 4e6 m。
  float fragDist = fragWorldDistance(depth);
  bool isSky = fragDist > 2.0e7;

  if (isSky) {
    vec3 atmo = atmosphereScatter(ro, rd, sun, 1e12, uPrimarySteps, uLightSteps, uMultiScatter);
    // 消除低地平线长光程瑞利蓝衰导致的轻微黄绿雾带，保持清澈海天蓝白渐变。
    // 多重散射接管后人工提亮只留极小保险，避免把地平线糊成白板。
    vec3 upLocal = normalize(ro);
    float elev = clamp(dot(rd, upLocal), 0.0, 1.0);
    float dayHoriz = smoothstep(0.02, 0.24, dot(sun, upLocal));
    float horizBand = (1.0 - smoothstep(0.0, 0.14, elev)) * dayHoriz;
    vec3 cleanHorizon = vec3(0.46, 0.72, 0.94) * (0.82 + 0.18 * max(dot(rd, sun), 0.0));
    atmo = mix(atmo, max(atmo, cleanHorizon), horizBand * 0.20);
    vec3 sky = skySunDisplay(atmo, uExposure, ro, rd, sun, uExposure);
    out_FragColor = mix(scene, vec4(sky, 1.0), 1.0 - u_underwater);
    return;
  }

  // 地景像素：先基于相机真实海拔与二阶曲率反解片元真实海拔 h1（全阶段共享，避免重复计算）。
  vec3 upLocal = normalize(ro);
  float h0 = max(uCameraHeight, 0.0);
  vec3 pC = rd * fragDist;
  float localR = max(length(ro) - h0, 1.0e6);
  float relUp = dot(pC, upLocal);
  float relHoriz2 = max(dot(pC, pC) - relUp * relUp, 0.0);
  float h1 = max(h0 + relUp + 0.5 * relHoriz2 / localR, 0.0);

  // 严格区分真实陆地地形与开阔海面/近景作业船：海面 h1≈2.25m、近船低空 <25m 均精确屏蔽。
  float seaExclude = smoothstep(3.8, 12.0, h1);
  float nearVesselExclude = 1.0 - (1.0 - smoothstep(180.0, 420.0, fragDist)) * (1.0 - smoothstep(18.0, 32.0, h1));
  float landMask = seaExclude * nearVesselExclude * (1.0 - smoothstep(55000.0, 90000.0, fragDist));

  float dayK = clamp(dot(sun, upLocal) * 5.0 + 0.55, 0.06, 1.0);
  vec3 litScene = scene.rgb * mix(vec3(0.2), vec3(1.0), dayK);

  // 物理太阳透射色：地形重打光与高度雾共用，避免重复积分。
  vec3 sunT = vec3(1.0);
  bool needRelight = (uTerrainRelight > 0.001 || uTerrainDetail > 0.001) && landMask > 0.005 && uSpaceFade > 0.01;
  bool needHeightFog = uHeightFogDensity > 0.001 && uSpaceFade > 0.003;
  if (needRelight || needHeightFog) sunT = sunTransmittance(ro, sun);
  vec3 sunHue = sunT / max(max(sunT.r, max(sunT.g, sunT.b)), 1e-4);

  // UE5 级屏幕空间地形渲染：双环平滑坡面法线 + 山谷沟壑 AO + 世界锁点程序化微细节（林冠/岩壁）+ 太阳/天光重布光。
  if (needRelight) {
    vec2 texel = 1.0 / czm_viewport.zw;
    float tol = max(14.0, fragDist * 0.045);
    // 内环 ±1px 与外环 ±2.5px 均采用相机相对坐标差分（避免 ECEF 6.37e6 m float32 量化噪点）。
    float dL1 = fragWorldDistanceAt(gl_FragCoord.xy + vec2(-1.0, 0.0), texture(depthTexture, uv - vec2(texel.x, 0.0)).r);
    float dR1 = fragWorldDistanceAt(gl_FragCoord.xy + vec2( 1.0, 0.0), texture(depthTexture, uv + vec2(texel.x, 0.0)).r);
    float dD1 = fragWorldDistanceAt(gl_FragCoord.xy + vec2(0.0, -1.0), texture(depthTexture, uv - vec2(0.0, texel.y)).r);
    float dU1 = fragWorldDistanceAt(gl_FragCoord.xy + vec2(0.0,  1.0), texture(depthTexture, uv + vec2(0.0, texel.y)).r);
    vec3 pL1 = (dL1 < 2.0e7 && abs(dL1 - fragDist) < tol) ? skyRayDir(uv - vec2(texel.x, 0.0)) * dL1 : pC;
    vec3 pR1 = (dR1 < 2.0e7 && abs(dR1 - fragDist) < tol) ? skyRayDir(uv + vec2(texel.x, 0.0)) * dR1 : pC;
    vec3 pD1 = (dD1 < 2.0e7 && abs(dD1 - fragDist) < tol) ? skyRayDir(uv - vec2(0.0, texel.y)) * dD1 : pC;
    vec3 pU1 = (dU1 < 2.0e7 && abs(dU1 - fragDist) < tol) ? skyRayDir(uv + vec2(0.0, texel.y)) * dU1 : pC;
    vec3 n1 = cross(pR1 - pL1, pU1 - pD1);
    float l1 = length(n1);
    if (l1 > 1e-6) { n1 /= l1; if (dot(n1, rd) > 0.0) n1 = -n1; } else { n1 = upLocal; }

    vec2 step2 = texel * 2.5;
    float dL2 = fragWorldDistanceAt(gl_FragCoord.xy + vec2(-2.5, 0.0), texture(depthTexture, uv - vec2(step2.x, 0.0)).r);
    float dR2 = fragWorldDistanceAt(gl_FragCoord.xy + vec2( 2.5, 0.0), texture(depthTexture, uv + vec2(step2.x, 0.0)).r);
    float dD2 = fragWorldDistanceAt(gl_FragCoord.xy + vec2(0.0, -2.5), texture(depthTexture, uv - vec2(0.0, step2.y)).r);
    float dU2 = fragWorldDistanceAt(gl_FragCoord.xy + vec2(0.0,  2.5), texture(depthTexture, uv + vec2(0.0, step2.y)).r);
    float tol2 = tol * 2.2;
    vec3 pL2 = (dL2 < 2.0e7 && abs(dL2 - fragDist) < tol2) ? skyRayDir(uv - vec2(step2.x, 0.0)) * dL2 : pC;
    vec3 pR2 = (dR2 < 2.0e7 && abs(dR2 - fragDist) < tol2) ? skyRayDir(uv + vec2(step2.x, 0.0)) * dR2 : pC;
    vec3 pD2 = (dD2 < 2.0e7 && abs(dD2 - fragDist) < tol2) ? skyRayDir(uv - vec2(0.0, step2.y)) * dD2 : pC;
    vec3 pU2 = (dU2 < 2.0e7 && abs(dU2 - fragDist) < tol2) ? skyRayDir(uv + vec2(0.0, step2.y)) * dU2 : pC;
    vec3 n2 = cross(pR2 - pL2, pU2 - pD2);
    float l2 = length(n2);
    if (l2 > 1e-6) { n2 /= l2; if (dot(n2, rd) > 0.0) n2 = -n2; } else { n2 = n1; }

    vec3 geoN = normalize(n1 * 0.42 + n2 * 0.58);

    // 屏幕空间山谷/沟壑 AO 与山脊提亮：凹谷处邻域深度更近，自动压出深邃环境光遮蔽。
    float avgD2 = 0.25 * (
      (abs(dL2 - fragDist) < tol2 ? dL2 : fragDist) +
      (abs(dR2 - fragDist) < tol2 ? dR2 : fragDist) +
      (abs(dD2 - fragDist) < tol2 ? dD2 : fragDist) +
      (abs(dU2 - fragDist) < tol2 ? dU2 : fragDist)
    );
    float concavity = clamp((fragDist - avgD2) / max(fragDist * 0.011, 5.0), -1.0, 1.0);
    float valleyAO = clamp(1.0 - max(concavity, 0.0) * 0.44, 0.56, 1.0);
    float ridgeBoost = clamp(-min(concavity, 0.0) * 0.20, 0.0, 0.20);

    // 卫片反照率去平光、无振铃局部微对比锐化与电影级色调整理：
    // 1) 4 邻域微对比增强直接还原真实树冠、山脊与海岸细节（消除卫片双线性采样发糊）；
    // 2) 柔膝压缩过曝白顶/储罐；3) 消除卫星图脏黄闷绿。
    vec3 albedo = litScene;
    if (uTerrainDetail > 0.005) {
      vec2 shStep = texel * 1.25;
      vec3 cAvg = 0.25 * (
        texture(colorTexture, uv - vec2(shStep.x, 0.0)).rgb +
        texture(colorTexture, uv + vec2(shStep.x, 0.0)).rgb +
        texture(colorTexture, uv - vec2(0.0, shStep.y)).rgb +
        texture(colorTexture, uv + vec2(0.0, shStep.y)).rgb
      ) * mix(vec3(0.2), vec3(1.0), dayK);
      float sharpAmt = uTerrainDetail * (1.0 - smoothstep(2500.0, 14000.0, fragDist)) * 0.58;
      albedo = max(albedo + clamp((albedo - cAvg) * sharpAmt, vec3(-0.085), vec3(0.085)), vec3(0.0));
    }
    float luma = dot(albedo, vec3(0.299, 0.587, 0.114));
    float hiExcess = max(luma - 0.66, 0.0);
    albedo *= 1.0 / (1.0 + hiExcess * 1.25);
    float slope = 1.0 - clamp(dot(geoN, upLocal), 0.0, 1.0);
    float cliffMask = smoothstep(0.15, 0.45, slope);
    float vegMask = clamp((albedo.g - max(albedo.r, albedo.b) * 0.88) * 4.5, 0.0, 1.0) * (1.0 - cliffMask * 0.55);
    float builtMask = smoothstep(0.54, 0.78, luma) * (1.0 - vegMask);
    // 消除卫星图偏黄闷绿，拉出 UE5 写实林地深翠与岩坡质感。
    albedo = mix(albedo, albedo * vec3(0.90, 1.03, 0.96), vegMask * 0.50);

    // 世界锁点域扭曲 3 层有机微细节（双精度 uCamModEN 防抖动，域扭曲彻底杜绝方形噪声点阵）。
    float detailFade = (1.0 - smoothstep(1200.0, 8500.0, fragDist)) * smoothstep(25.0, 120.0, fragDist);
    float detailAmt = uTerrainDetail * detailFade * landMask;
    vec3 microN = geoN;
    if (detailAmt > 0.005) {
      vec2 worldEN = uCamModEN + vec2(dot(pC, uEnuEast), dot(pC, uEnuNorth));
      mat2 rot1 = mat2(0.80, -0.60, 0.60, 0.80);
      mat2 rot2 = mat2(0.54, 0.84, -0.84, 0.54);
      vec3 f1 = terrainNoiseD(worldEN * (1.0 / 28.0));
      vec2 warped = worldEN + vec2(f1.y, f1.z) * 4.5;
      vec3 f2 = terrainNoiseD((rot1 * warped) * (1.0 / 9.5));
      vec3 f3 = terrainNoiseD((rot2 * (warped + vec2(f2.z, -f2.y) * 1.8)) * (1.0 / 3.4));
      // 近景高阶高频权重随距离平滑收敛防摩尔纹。
      float fineW = 1.0 - smoothstep(280.0, 1400.0, fragDist);
      float fbmVal = (f1.x - 0.5) * 0.40 + (f2.x - 0.5) * 0.38 + (f3.x - 0.5) * 0.22 * fineW;
      vec2 fbmGrad = f1.yz * 0.30 + (transpose(rot1) * f2.yz) * 0.44 + (transpose(rot2) * f3.yz) * 0.28 * fineW;
      // 陡峭岩壁叠加水平岩层节理，林地叠加有机树冠簇微凹凸；建筑道路保持平整。
      float strata = sin(h1 * 0.45 + f1.x * 3.8) * 0.30 * cliffMask;
      vec2 mSlope = fbmGrad * mix(0.24, 0.46, max(vegMask, cliffMask)) * (1.0 - builtMask * 0.78);
      mSlope.y += strata * 0.22;
      microN = normalize(geoN - (uEnuEast * mSlope.x + uEnuNorth * mSlope.y) * detailAmt);
      // 柔和有机微颗粒反照率：增强近中景山林与岩面微层次，避免颗粒感过硬。
      float texMod = 1.0 + (fbmVal * 0.34 + strata * 0.12) * detailAmt * (1.0 - builtMask * 0.80);
      albedo *= clamp(texMod, 0.84, 1.18);
      vec3 rockTint = mix(vec3(0.45, 0.43, 0.40), vec3(0.35, 0.38, 0.41), f1.x);
      albedo = mix(albedo, mix(albedo, rockTint, 0.36), cliffMask * detailAmt * 0.48);
    }

    // UE5 戏剧性太阳/冷蓝天光重布光：阳坡暖金日照 + 阴坡清澈钴蓝天光阴影 + 山谷 AO。
    float ndotl = max(dot(microN, sun), 0.0);
    float ndotlMacro = max(dot(geoN, sun), 0.0);
    float sunUp = smoothstep(-0.02, 0.24, dot(sun, upLocal));
    float skyVis = 0.52 + 0.48 * clamp(dot(microN, upLocal), 0.0, 1.0);
    vec3 skyShadow = mix(vec3(0.24, 0.36, 0.58), vec3(0.38, 0.54, 0.76), sunUp) * skyVis * valleyAO;
    vec3 sunDirect = sunHue * (1.42 * ndotl + 0.18 * ndotlMacro + ridgeBoost) * sunUp;
    // 阳坡植被柔和透光反跳，让向阳山脊绿得通透鲜活。
    vec3 foliageBounce = vec3(0.09, 0.15, 0.05) * vegMask * ndotl * sunUp;
    vec3 relit = albedo * (skyShadow * 0.62 + sunDirect * 1.05 + foliageBounce);
    // 温和斜率+陆地门控：连绵山坡与丘陵全段立体化，平地适度保留原貌。
    float hillWeight = 0.44 + 0.56 * smoothstep(0.015, 0.11, slope);
    litScene = mix(litScene, relit, uTerrainRelight * landMask * hillWeight);
  }

  // UE5 式高度指数雾 + 山区专属层次空气透视：
  // 开阔海面保持通透低雾封顶，陆地山脉则叠加河谷轻岚与远山青蓝分层雾，拉开 UE 景深。
  if (needHeightFog) {
    float fogDist = min(fragDist, 60000.0);
    float H = max(uHeightFogFalloff, 20.0);
    float dh = (h1 - h0) / H;
    float heightAvg = abs(dh) < 1e-3 ? exp(-h0 / H) : (exp(-h0 / H) - exp(-h1 / H)) / dh;
    float fogOptDepth = uHeightFogDensity * 0.00018 * fogDist * clamp(heightAvg, 0.0, 1.5) * uSpaceFade;
    // 海面高度雾严格封顶，保持通透深蓝；
    float seaFog = min((1.0 - exp(-fogOptDepth)) * smoothstep(500.0, 3200.0, fragDist), 0.45);
    // 山区专属分层雾：前景实、中景润、远山青蓝分层（避免中景过早泛白）。
    float valleyBand = 1.0 - smoothstep(15.0, 180.0, h1);
    float valleyMist = (1.0 - exp(-fogDist * 0.000085 * (0.40 + 0.85 * valleyBand))) * smoothstep(1400.0, 7000.0, fragDist);
    float ridgeAerial = (1.0 - exp(-max(fogDist - 2200.0, 0.0) * 0.000048)) * smoothstep(2200.0, 11000.0, fragDist);
    float landFog = min(max(seaFog, valleyMist * 0.32 + ridgeAerial * 0.50) * (0.35 + 0.65 * clamp(uHeightFogDensity / 0.2, 0.0, 1.6)), 0.70);
    float hFog = mix(seaFog, landFog, landMask);
    float sunFwd = pow(max(dot(rd, sun), 0.0), 6.0);
    vec3 seaFogCol = mix(vec3(0.48, 0.66, 0.84), sunHue * vec3(1.06, 0.94, 0.80), sunFwd * 0.55);
    vec3 mountainFogCol = mix(vec3(0.56, 0.72, 0.88), sunHue * vec3(1.04, 0.96, 0.86), sunFwd * 0.48);
    vec3 fogCol = mix(seaFogCol, mountainFogCol, landMask) * mix(0.18, 1.0, dayK);
    litScene = mix(litScene, fogCol, hFog);
  }

  // 高空衰减到 0：整屏雾程都是百公里级，内散射会把贴地影像糊成纯蓝——
  // 直接透传原色并跳过 raymarch（近地分支保持原样）。
  if (fragDist < 600.0 || uSpaceFade < 0.003) {
    out_FragColor = mix(scene, vec4(litScene, scene.a), 1.0 - u_underwater);
    return;
  }
  vec3 atmo = atmosphereScatter(ro, rd, sun, fragDist, 8.0, 4.0, uMultiScatter);
  vec3 odR = vec3(0.0);
  float odM = 0.0;
  viewOpticalDepth(ro, rd, fragDist, 8.0, odR, odM);
  vec3 T = exp(-(uBetaR * odR + uBetaM * 1.1 * odM));
  // 600 m → 3500 m 平滑渐入，消除原先 3 km 硬切接缝。
  float distFade = smoothstep(600.0, 3500.0, fragDist);
  float k = uHazeStrength * uSpaceFade * distFade;
  // 远距离内散射轻暖偏：压掉纯蓝雾霭，贴近实拍空气感
  vec3 color = litScene * mix(vec3(1.0), T, k) +
               softFilmic(atmo * uExposure) * k * dayK * vec3(1.05, 1.0, 0.93);
  out_FragColor = mix(scene, vec4(color, scene.a), 1.0 - u_underwater);
}
`;

/**
 * 创建大气散射与 UE5 级地形重打光/微细节/山岚雾后处理阶段。
 */
export function createAtmosphereStage(params: AtmosphereParams, isUnderwater?: () => number): Cesium.PostProcessStage {
  const camModScratch = new Cesium.Cartesian2();
  const eastScratch = new Cesium.Cartesian3(1, 0, 0);
  const northScratch = new Cesium.Cartesian3(0, 1, 0);
  return new Cesium.PostProcessStage({
    name: "dredge3d_atmosphere",
    fragmentShader: FS,
    textureScale: params.textureScale,
    uniforms: {
      uShow: () => (params.show ? 1.0 : 0.0),
      u_underwater: () => (isUnderwater?.() ?? 0.0),
      uExposure: () => params.exposure,
      uHazeStrength: () => params.hazeStrength,
      uPrimarySteps: () => params.primarySteps,
      uLightSteps: () => params.lightSteps,
      uSpaceFade: () => params.spaceFade ?? 1.0,
      uMultiScatter: () => params.multiScatter,
      uHeightFogDensity: () => params.heightFogDensity,
      uHeightFogFalloff: () => params.heightFogFalloff,
      uTerrainRelight: () => params.terrainRelight,
      uTerrainDetail: () => params.terrainDetail,
      uCameraHeight: () => params.cameraHeight ?? 0.0,
      uCamModEN: () => {
        const mod = params.cameraModEN;
        camModScratch.x = mod ? mod[0] : 0;
        camModScratch.y = mod ? mod[1] : 0;
        return camModScratch;
      },
      uEnuEast: () => {
        const e = params.enuEast;
        if (e) { eastScratch.x = e[0]; eastScratch.y = e[1]; eastScratch.z = e[2]; }
        return eastScratch;
      },
      uEnuNorth: () => {
        const n = params.enuNorth;
        if (n) { northScratch.x = n[0]; northScratch.y = n[1]; northScratch.z = n[2]; }
        return northScratch;
      },
      // 社区口味（wwwtyro/glsl-atmosphere）：蓝通道 33.1→22.4 压去全景偏蓝
      uBetaR: () =>
        new Cesium.Cartesian3(
          5.5e-6 * params.rayleighMul,
          13.0e-6 * params.rayleighMul,
          params.rayleighBlue * params.rayleighMul,
        ),
      // 气溶胶上调（浊度↑）：天际线白化，替代纯蓝雾霭
      uBetaM: () => 8.0e-6 * params.mieMul,
      uMieG: () => params.mieG,
      uSunIntensity: () => params.sunIntensity,
    },
  });
}
