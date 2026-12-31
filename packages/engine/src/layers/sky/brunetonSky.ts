/**
 * Bruneton 预计算散射的天空 stage（spike，2026-12-13）。
 *
 * 来源：Scrawk/Brunetons-Improved-Atmospheric-Scattering（BSD-3-Clause，
 * Copyright (c) 2017 Eric Bruneton；底层模型 INRIA 2008，同 BSD-3）。
 * 天空像素＝单次散射 LUT 查表（Rayleigh+Mie，相函数运行时乘）；
 * 地景像素沿用现有 raymarch 雾霭分支（aerial perspective 行为零变化）；
 * 日轮与日华沿用现有解析太阳透过率（与 raymarch 版同一套视觉）。
 *
 * LUT 由 brunetonLuts.ts 启动期烘成 fixed16 定点图集（sampler2D 载体）。
 * 只换天空散射核心，用于与 raymarch 同机位对拍后决定去留。
 */

import * as Cesium from "cesium";
import { GLSL_MATH } from "./glslCommon";
import type { AtmosphereParams } from "./atmosphere";
import { S_SCAT, S_TRANS, type BrunetonLuts } from "./brunetonLuts";

// 曝光标定增益：Bruneton 辐射量级与 raymarch（sunIntensity 已烘入）不同标度。
// 2026-12-13 同机位对拍标定：6＝正午蓝天饱和度与日落光带的最优折中；?gain= 可覆盖。
const gainQ = parseFloat(new URLSearchParams(window.location.search).get("gain") ?? "");
const SKY_GAIN = Number.isFinite(gainQ) && gainQ > 0 ? gainQ : 6.0;

const FS = /* glsl */ `
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D uTransTex;
uniform sampler2D uScatterTex;
uniform sampler2D uMs0;
uniform sampler2D uMs1;
in vec2 v_textureCoordinates;

uniform float uExposure;
uniform float uExposureB;
uniform float uShow;
uniform float u_underwater;
uniform float uHazeStrength;
uniform float uSpaceFade;
uniform float uPlaneW;
uniform float uMU;
uniform float uR;
uniform float uMus;
uniform float uNU;
uniform float uScatterW;
uniform float uScatterH;
uniform float uTransW;
uniform float uTransH;

${GLSL_MATH}

// ---------- Bruneton 常数与 LUT 读取 ----------
const float B_BOTTOM = 6371000.0;
const float B_TOP = 6431000.0;
const float B_SUN_ANG = 0.004675;
const float B_MU_S_MIN = -0.5;
const float B_S_TRANS = ${S_TRANS.toFixed(1)};
const float B_S_SCAT = ${S_SCAT.toFixed(1)};

float bSafeSqrt(float a) { return sqrt(max(a, 0.0)); }
float bClampRadius(float r) { return clamp(r, B_BOTTOM, B_TOP); }
float bDistTop(float r, float mu) {
  return max(-r * mu + bSafeSqrt(r * r * (mu * mu - 1.0) + B_TOP * B_TOP), 0.0);
}
float bDistBottom(float r, float mu) {
  return max(-r * mu - bSafeSqrt(r * r * (mu * mu - 1.0) + B_BOTTOM * B_BOTTOM), 0.0);
}
bool bRayHitsGround(float r, float mu) {
  return mu < 0.0 && r * r * (mu * mu - 1.0) + B_BOTTOM * B_BOTTOM >= 0.0;
}
float bTcFromUnit(float x, float n) { return 0.5 / n + x * (1.0 - 1.0 / n); }

// 透射率图集：三平面各一次双线性抽头（fixed16 解码）
vec3 bTransTop(float r, float mu) {
  float H = sqrt(B_TOP * B_TOP - B_BOTTOM * B_BOTTOM);
  float rho = bSafeSqrt(r * r - B_BOTTOM * B_BOTTOM);
  float d = bDistTop(r, mu);
  float dmin = B_TOP - r;
  float dmax = rho + H;
  vec2 uvPlane = vec2(
    bTcFromUnit((d - dmin) / (dmax - dmin), 256.0),
    bTcFromUnit(rho / H, uTransH));
  vec3 T = vec3(0.0);
  for (int p = 0; p < 3; p++) {
    vec2 uv = vec2((float(p) * 256.0 + uvPlane.x * 256.0) / uTransW, uvPlane.y);
    vec4 c = textureLod(uTransTex, uv, 0.0);
    T[p] = (256.0 * c.r + c.g) / 257.0 * B_S_TRANS;
  }
  return T;
}

// 相函数（上游逐字）
float bRayleighPhase(float nu) { return 3.0 / (16.0 * PI) * (1.0 + nu * nu); }
float bMiePhase(float nu) {
  float g = 0.8;
  float k = 3.0 / (8.0 * PI) * (1.0 - g * g) / (2.0 + g * g);
  return k * (1.0 + nu * nu) / pow(abs(1.0 + g * g - 2.0 * g * nu), 1.5);
}

// (r,mu,mu_s,nu) -> 4D texel 坐标（上游 improved mapping）
vec4 bUvwz(float r, float mu, float muS, float nu, bool hits) {
  float H = sqrt(B_TOP * B_TOP - B_BOTTOM * B_BOTTOM);
  float rho = bSafeSqrt(r * r - B_BOTTOM * B_BOTTOM);
  float uRu = bTcFromUnit(rho / H, uR);
  float rmu = r * mu;
  float disc = rmu * rmu - r * r + B_BOTTOM * B_BOTTOM;
  float uMu;
  if (hits) {
    float d = -rmu - bSafeSqrt(disc);
    float dmin = r - B_BOTTOM;
    float dmax = rho;
    uMu = 0.5 - 0.5 * bTcFromUnit(dmax == dmin ? 0.0 : (d - dmin) / (dmax - dmin), uMU / 2.0);
  } else {
    float d = -rmu + bSafeSqrt(disc + H * H);
    float dmin = B_TOP - r;
    float dmax = rho + H;
    uMu = 0.5 + 0.5 * bTcFromUnit((d - dmin) / (dmax - dmin), uMU / 2.0);
  }
  float d = bDistTop(B_BOTTOM, muS);
  float dmin = B_TOP - B_BOTTOM;
  float dmax = H;
  float a = (d - dmin) / (dmax - dmin);
  float A = -2.0 * B_MU_S_MIN * B_BOTTOM / (dmax - dmin);
  float uMuS = bTcFromUnit(max(1.0 - a / A, 0.0) / (1.0 + a), uMus);
  return vec4((nu + 1.0) / 2.0, uMuS, uMu, uRu);
}

// 单平面散射查表：nu 手动两抽头 + r 切片两抽头 + 切片内硬件双线性
float bScatterPlane(sampler2D tex, float plane, float r, float mu, float muS, float nu, bool hits) {
  vec4 uvwz = bUvwz(r, mu, muS, nu, hits);
  float texCoordX = uvwz.x * (uNU - 1.0);
  float texX = floor(texCoordX);
  float lerpX = texCoordX - texX;
  float X0 = texX * uMus + uvwz.y * uMus - 0.5;
  float Y = uvwz.z * uMU - 0.5;
  float Z = uvwz.w * uR - 0.5;
  float z0 = clamp(floor(Z), 0.0, uR - 1.0);
  float zf = Z - z0;
  float sum = 0.0;
  for (int n = 0; n < 2; n++) {
    float X = X0 + float(n) * uMus;
    vec2 xy = vec2(clamp(X, 0.0, uPlaneW - 1.0), clamp(Y, 0.0, uMU - 1.0));
    for (int s = 0; s < 2; s++) {
      float z = s == 0 ? z0 : min(z0 + 1.0, uR - 1.0);
      vec2 uv = vec2(
        (plane * uPlaneW + xy.x + 0.5) / uScatterW,
        (z * uMU + xy.y + 0.5) / uScatterH);
      vec4 c = textureLod(tex, uv, 0.0);
      float v = (256.0 * c.r + c.g) / 257.0 * B_S_SCAT;
      float w = s == 0 ? 1.0 - zf : zf;
      sum += v * w * (n == 0 ? 1.0 - lerpX : lerpX);
    }
  }
  return sum;
}

vec3 bSkyRadiance(vec3 ro, vec3 rd, vec3 sun) {
  float r = length(ro);
  float mu = dot(ro, rd) / r;
  float muS = dot(ro, sun) / r;
  float nu = dot(rd, sun);
  bool hits = bRayHitsGround(r, mu);
  vec3 rayleigh = vec3(0.0);
  vec3 mie = vec3(0.0);
  vec3 ms = vec3(0.0);
  for (int p = 0; p < 3; p++) {
    rayleigh[p] = bScatterPlane(uScatterTex, float(p), r, mu, muS, nu, hits);
    mie[p] = bScatterPlane(uScatterTex, float(p) + 3.0, r, mu, muS, nu, hits);
    // 多重散射各阶辐射已含相函数，直接累加
    ms[p] = bScatterPlane(uMs0, float(p), r, mu, muS, nu, hits)
          + bScatterPlane(uMs1, float(p), r, mu, muS, nu, hits);
  }
  return rayleigh * bRayleighPhase(nu) + mie * bMiePhase(nu) + ms;
}

void main() {
  vec2 uv = v_textureCoordinates;
  vec4 scene = texture(colorTexture, uv);
  float depth = texture(depthTexture, uv).r;

  if (uShow < 0.5) {
    out_FragColor = scene;
    return;
  }
  if (u_underwater >= 0.999) {
    out_FragColor = scene;
    return;
  }

  vec3 ro = czm_viewerPositionWC;
  vec3 rd = skyRayDir(uv);
  vec3 sun = normalize(czm_sunDirectionWC);

  float fragDist = fragWorldDistance(depth);
  bool isSky = fragDist > 2.0e7;

  if (isSky) {
    vec3 atmo = bSkyRadiance(ro, rd, sun);
    vec3 sky = skySunDisplay(atmo, uExposureB, ro, rd, sun, uExposure);
    out_FragColor = mix(scene, vec4(sky, 1.0), 1.0 - u_underwater);
    return;
  }

  // 地景像素：与 raymarch 版同一套雾霭分支（行为零变化）
  float dayK = clamp(dot(sun, normalize(ro)) * 5.0 + 0.55, 0.06, 1.0);
  if (fragDist < 3000.0 || uSpaceFade < 0.003) {
    out_FragColor = mix(scene, vec4(scene.rgb * mix(vec3(0.2), vec3(1.0), dayK), scene.a), 1.0 - u_underwater);
    return;
  }
  vec3 atmo = atmosphereScatter(ro, rd, sun, fragDist, 8.0, 4.0);
  vec3 odR = vec3(0.0);
  float odM = 0.0;
  viewOpticalDepth(ro, rd, fragDist, 8.0, odR, odM);
  vec3 T = exp(-(uBetaR * odR + uBetaM * 1.1 * odM));
  float k = uHazeStrength * uSpaceFade;
  vec3 color = scene.rgb * mix(vec3(0.2), vec3(1.0), dayK) * mix(vec3(1.0), T, k) +
               softFilmic(atmo * uExposure) * k * dayK * vec3(1.05, 1.0, 0.93);
  out_FragColor = mix(scene, vec4(color, scene.a), 1.0 - u_underwater);
}
`;

export function createBrunetonStage(
  params: AtmosphereParams,
  luts: BrunetonLuts,
  isUnderwater?: () => number,
): Cesium.PostProcessStage {
  const s = luts.sizes;
  return new Cesium.PostProcessStage({
    // 名字必须与 raymarch 版一致：云合成 stage 按名 "dredge3d_atmosphere"
    // 绑定大气输出缓冲（clouds.ts atmoFallback 默认值），改名会断链。
    name: "dredge3d_atmosphere",
    fragmentShader: FS,
    textureScale: params.textureScale,
    uniforms: {
      uTransTex: luts.transmittance,
      uScatterTex: luts.scatter,
      uMs0: luts.multiple[0],
      uMs1: luts.multiple[1],
      uShow: () => (params.show ? 1.0 : 0.0),
      u_underwater: () => (isUnderwater?.() ?? 0.0),
      uExposure: () => params.exposure,
      uExposureB: () => params.exposure * SKY_GAIN,
      uHazeStrength: () => params.hazeStrength,
      uSpaceFade: () => params.spaceFade ?? 1.0,
      uBetaR: () =>
        new Cesium.Cartesian3(
          5.5e-6 * params.rayleighMul,
          13.0e-6 * params.rayleighMul,
          params.rayleighBlue * params.rayleighMul,
        ),
      uBetaM: () => 8.0e-6 * params.mieMul,
      uMieG: () => params.mieG,
      uSunIntensity: () => params.sunIntensity,
      uPlaneW: () => s.planeW,
      uMU: () => s.mu,
      uR: () => s.r,
      uMus: () => s.mus,
      uNU: () => s.nu,
      uScatterW: () => s.scatterW,
      uScatterH: () => s.scatterH,
      uTransW: () => s.transW,
      uTransH: () => s.transH,
    },
  });
}
