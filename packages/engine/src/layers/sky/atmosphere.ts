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

${GLSL_MATH}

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
    vec3 atmo = atmosphereScatter(ro, rd, sun, 1e12, uPrimarySteps, uLightSteps);
    // 消除低地平线长光程瑞利蓝衰导致的轻微黄绿雾带，保持清澈海天蓝白渐变。
    // 0.45→0.22（2026-12-05）：臭氧项从物理上压掉长程红绿，人工提亮只留一点保险，
    // 免得两道补偿叠加把地平线糊成白板。
    vec3 upLocal = normalize(ro);
    float elev = clamp(dot(rd, upLocal), 0.0, 1.0);
    float dayHoriz = smoothstep(0.02, 0.24, dot(sun, upLocal));
    float horizBand = (1.0 - smoothstep(0.0, 0.14, elev)) * dayHoriz;
    vec3 cleanHorizon = vec3(0.46, 0.72, 0.94) * (0.82 + 0.18 * max(dot(rd, sun), 0.0));
    atmo = mix(atmo, max(atmo, cleanHorizon), horizBand * 0.22);
    vec3 sky = skySunDisplay(atmo, uExposure, ro, rd, sun, uExposure);
    out_FragColor = mix(scene, vec4(sky, 1.0), 1.0 - u_underwater);
    return;
  }

  // 地景像素：物理雾霭（aerial perspective）。近处 600 m 内散射量可忽略，
  // 只随日高压暗色调，省掉全场景近景像素的双重 raymarch（帧时大头之一）。fragDist 已在天空判据处反解。
  float dayK = clamp(dot(sun, normalize(ro)) * 5.0 + 0.55, 0.06, 1.0);
  // 高空衰减到 0：整屏雾程都是百公里级，内散射会把贴地影像糊成纯蓝——
  // 直接透传原色并跳过 raymarch（近地分支保持原样）。
  if (fragDist < 600.0 || uSpaceFade < 0.003) {
    out_FragColor = mix(scene, vec4(scene.rgb * mix(vec3(0.2), vec3(1.0), dayK), scene.a), 1.0 - u_underwater);
    return;
  }
  vec3 atmo = atmosphereScatter(ro, rd, sun, fragDist, 8.0, 4.0);
  vec3 odR = vec3(0.0);
  float odM = 0.0;
  viewOpticalDepth(ro, rd, fragDist, 8.0, odR, odM);
  vec3 T = exp(-(uBetaR * odR + uBetaM * 1.1 * odM));
  // 600 m → 3500 m 平滑渐入，消除原先 3 km 硬切接缝。
  float distFade = smoothstep(600.0, 3500.0, fragDist);
  float k = uHazeStrength * uSpaceFade * distFade;
  // 远距离内散射轻暖偏：压掉纯蓝雾霭，贴近实拍空气感
  vec3 color = scene.rgb * mix(vec3(0.2), vec3(1.0), dayK) * mix(vec3(1.0), T, k) +
               softFilmic(atmo * uExposure) * k * dayK * vec3(1.05, 1.0, 0.93);
  out_FragColor = mix(scene, vec4(color, scene.a), 1.0 - u_underwater);
}
`;

export function createAtmosphereStage(params: AtmosphereParams, isUnderwater?: () => number): Cesium.PostProcessStage {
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
