/**
 * 水下 god rays（光柱）后处理（spike 移植，2026-12-14）。
 *
 * 来源：ivanfioravanti/open-water-webgpu 的 shafts.js（compute shader，
 * 24 步单散射 raymarch，1/3 分辨率，深度存 α）。仓库为纯 WebGPU 单文件 demo；
 * 本移植把 compute 重排为 Cesium PostProcessStage：
 * - dredge3d_godrays：逐像素 raymarch 水体单散射，写 rgb=光色×积分、α=路径长；
 * - dredge3d_godray_composite：深度感知 2×2 gather（防光溢过轮廓）叠到场景色。
 * 上游噪声场为 3D texture，此处用 2D 值噪声双采样替代；
 * 上游 sunAccess（礁石/泳者阴影图）在开阔海面无遮挡物，跳过。
 * 仅水下生效：两个 stage 由 isUnderwater 门控 enabled。
 */

import * as Cesium from "cesium";

// 视图射线与片段世界距离：与 sky/glslCommon 同式自包含一份，
// 避免 water→sky 依赖成环（依赖门禁 R2）。
const VIEW_GLSL = /* glsl */ `
vec3 skyRayDir(vec2 uv) {
  vec2 ndc = uv * 2.0 - 1.0;
  vec4 clip = vec4(ndc, -1.0, 1.0);
  vec4 eye = czm_inverseProjection * clip;
  return normalize(czm_inverseViewRotation * (eye.xyz / eye.w));
}
float fragWorldDistance(float depth) {
  if (depth >= 0.999999) return 1.0e9;
  vec4 eyeCoord = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
  if (abs(eyeCoord.w) < 1e-12) return 1.0e9;
  return length(eyeCoord.xyz / eyeCoord.w);
}
`;

const NOISE_GLSL = /* glsl */ `
float hash21(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}
`;

const SHAFTS_FS = /* glsl */ `
uniform sampler2D depthTexture;
uniform float uTime;
uniform float uUnder;
uniform vec3 uOrigin;
uniform vec3 uUp;
in vec2 v_textureCoordinates;
${VIEW_GLSL}
${NOISE_GLSL}
void main() {
  // 常启 stage：Cesium 依赖图不为 disabled stage 建条目，链内禁用会炸；
  // 门控放 shader 内早退。
  if (uUnder < 0.5) {
    out_FragColor = vec4(0.0);
    return;
  }
  vec2 uv = v_textureCoordinates;
  float d = min(24.0, fragWorldDistance(texture(depthTexture, uv).r));
  vec3 ro = czm_viewerPositionWC;
  vec3 rd = skyRayDir(uv);
  vec3 sun = normalize(czm_sunDirectionWC);
  float mu = clamp(dot(sun, rd), 0.0, 1.0);
  float phase = 0.0041 + 0.057 * mu * mu * mu;
  float stepSize = d / 24.0;
  float jitter = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(0.06711, 0.005837))));
  float sum = 0.0;
  for (int i = 0; i < 24; i++) {
    float h = (float(i) + jitter) * stepSize;
    vec3 p = ro + rd * h;
    vec2 st = p.xz;
    float depthBelow = dot(p - uOrigin, uUp);
    float shadeA = vnoise(st * 0.042 + vec2(0.0, uTime * 0.009));
    float shadeB = vnoise(st * 0.042 + vec2(0.37, uTime * 0.009 + 0.61));
    float cloud = smoothstep(0.507, 0.763, shadeA * 0.61 + 0.39 * shadeB);
    float lens = vnoise(st / 17.0 + vec2(uTime * 0.02, 0.0));
    float colA = vnoise(st * 0.158 + vec2(0.0, uTime * 0.013));
    float colB = vnoise(st * 0.158 + vec2(0.53, uTime * 0.013 + 0.29));
    float rays = smoothstep(0.47, 0.78, 0.62 * colB + 0.38 * colA);
    float beam = (0.44 + 1.05 * rays) * cloud + 0.19 * rays;
    float flux = 0.54 + 0.46 * min(2.84, lens);
    float att = exp(-0.105 * h + 0.083 * min(depthBelow, 0.0));
    sum += beam * flux * att;
  }
  vec3 lightColor = mix(vec3(0.32, 0.829, 1.0), vec3(0.716, 0.966, 1.0), mu * mu);
  out_FragColor = vec4(lightColor * sum * stepSize * phase, d);
}
`;

const COMPOSITE_FS = /* glsl */ `
uniform sampler2D uScene;
uniform sampler2D depthTexture;
uniform sampler2D uShafts;
uniform vec2 uShaftTexel;
uniform float uUnder;
uniform float uGain;
in vec2 v_textureCoordinates;
${VIEW_GLSL}
void main() {
  vec2 uv = v_textureCoordinates;
  // 链 inputPreviousStageTexture=false：colorTexture 是场景色而非前段输出，
  // 末段要拿云合成结果必须按名绑定（同 clouds.ts 的 uAtmoBuffer 套路）。
  vec4 scene = texture(uScene, uv);
  if (uUnder < 0.5) {
    out_FragColor = scene;
    return;
  }
  float d = fragWorldDistance(texture(depthTexture, uv).r);
  vec2 p = uv / uShaftTexel - 0.5;
  vec2 ij = floor(p);
  vec2 delta = fract(p);
  vec3 light = vec3(0.0);
  float total = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      vec2 off = vec2(float(i), float(j));
      vec4 beam = textureLod(uShafts, (ij + off + 0.5) * uShaftTexel, 0.0);
      vec2 a = 1.0 - abs(off - delta);
      float w = (a.x * a.y + 0.12) / (1.0 + abs(beam.a - d) * 3.3);
      float corr = clamp(d / max(0.05, beam.a), 0.0, 1.32);
      light += w * corr * beam.rgb;
      total += w;
    }
  }
  out_FragColor = vec4(scene.rgb + light / total * uGain, scene.a);
}
`;

export interface GodRayStages {
  shafts: Cesium.PostProcessStage;
  composite: Cesium.PostProcessStage;
  setEnabled(on: boolean): void;
}

export function createGodRayStages(
  isUnderwater: () => number,
  siteEcef: Cesium.Cartesian3,
  siteUp: Cesium.Cartesian3,
  clock: () => Cesium.JulianDate,
  shaftTexel: () => Cesium.Cartesian2,
  prevStageName: string,
): GodRayStages {
  const shafts = new Cesium.PostProcessStage({
    name: "dredge3d_godrays",
    fragmentShader: SHAFTS_FS,
    textureScale: 1 / 3,
    uniforms: {
      uTime: () =>
        Cesium.JulianDate.secondsDifference(
          clock(),
          Cesium.JulianDate.fromIso8601("2000-01-01T00:00:00Z"),
        ) % 3600.0,
      uUnder: () => (isUnderwater() > 0.5 ? 1 : 0),
      uOrigin: () => siteEcef,
      uUp: () => siteUp,
    },
  });
  const composite = new Cesium.PostProcessStage({
    name: "dredge3d_godray_composite",
    fragmentShader: COMPOSITE_FS,
    uniforms: {
      uScene: prevStageName,
      uShafts: "dredge3d_godrays",
      uShaftTexel: shaftTexel,
      uUnder: () => (isUnderwater() > 0.5 ? 1 : 0),
      uGain: () => 2.0,
    },
  });
  return {
    shafts,
    composite,
    setEnabled(on: boolean) {
      shafts.enabled = on;
      composite.enabled = on;
    },
  };
}