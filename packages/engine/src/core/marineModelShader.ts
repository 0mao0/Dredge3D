import * as Cesium from "cesium";

/** 通用海工模型环境光照与动态水线着色器（引擎层：不依赖特定模型 UV、材质名或配色）。 */
export const MARINE_MODEL_FRAGMENT_SHADER = /* glsl */ `
float marineHash3(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}

float marineNoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = marineHash3(i);
  float n100 = marineHash3(i + vec3(1.0, 0.0, 0.0));
  float n010 = marineHash3(i + vec3(0.0, 1.0, 0.0));
  float n110 = marineHash3(i + vec3(1.0, 1.0, 0.0));
  float n001 = marineHash3(i + vec3(0.0, 0.0, 1.0));
  float n101 = marineHash3(i + vec3(1.0, 0.0, 1.0));
  float n011 = marineHash3(i + vec3(0.0, 1.0, 1.0));
  float n111 = marineHash3(i + vec3(1.0, 1.0, 1.0));
  return mix(
    mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
    mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y),
    f.z
  );
}

void fragmentMain(FragmentInput fsInput, inout czm_modelMaterial material) {
  vec3 posWC = fsInput.attributes.positionWC;
  vec3 posMC = fsInput.attributes.positionMC;
  vec3 nEC = normalize(fsInput.attributes.normalEC);
  vec3 nWC = normalize(czm_inverseViewRotation * nEC);
  vec3 viewEC = normalize(-fsInput.attributes.positionEC);
  vec3 viewWC = normalize(czm_inverseViewRotation * viewEC);
  vec3 sunWC = normalize(czm_sunDirectionWC);

  float solarAlt = clamp(dot(sunWC, u_upWC), -0.1, 1.0);
  float dayLit = smoothstep(-0.04, 0.28, solarAlt);
  float upDot = dot(nWC, u_upWC);
  float ndv = clamp(dot(nEC, viewEC), 0.0, 1.0);
  float fresnel = pow(1.0 - ndv, 4.0);

  // 1. 通用 3D 空间工业漆面/钢板微表面起伏（无需 UV，消除纯色调色板塑料板感）
  float macroWear = marineNoise3(posMC * 0.42);
  float microGrain = marineNoise3(posMC * 2.65 + vec3(1.7, 3.1, 0.9));
  float panelStreak = marineNoise3(vec3(posMC.x * 1.4, posMC.y * 1.4, posMC.z * 0.35));
  float surfaceVar = (macroWear - 0.5) * 0.19 + (microGrain - 0.5) * 0.08 + (panelStreak - 0.5) * 0.10;

  vec3 baseDiffuse = max(material.diffuse, vec3(0.015));
  vec3 agedDiffuse = clamp(baseDiffuse * (1.0 + surfaceVar), vec3(0.0), vec3(1.0));

  // 2. 基于实时全局潮位 u_seaZ 的动态吃水湿润水渍带（wetline），按模型自身锚点高程消除地球曲率偏移
  float relH = dot(posWC - u_originWC, u_upWC) - u_seaZ;
  float splashWave = (marineNoise3(vec3(posMC.xy * 0.55, u_time * 0.40)) - 0.5) * 0.65;
  float wetTop = 1.55 + splashWave;
  float wetline = (1.0 - smoothstep(0.02, wetTop, relH)) * smoothstep(-2.4, -0.15, relH);
  float submerged = 1.0 - smoothstep(-0.35, 0.08, relH);

  // 湿润水膜效应：漫反射因内反射压深、粗糙度明显降低、镜面反光增强
  vec3 albedo = mix(agedDiffuse, agedDiffuse * vec3(0.52, 0.56, 0.60), wetline * 0.90);
  albedo = mix(albedo, mix(albedo, u_waterColor * 1.25, 0.55), submerged * 0.65);

  float rough = clamp(material.roughness, 0.25, 0.95);
  rough = clamp(rough + (macroWear - 0.5) * 0.24 - (microGrain - 0.5) * 0.10, 0.20, 0.96);
  rough = mix(rough, 0.10, wetline * 0.92);
  material.roughness = rough;
  material.diffuse = albedo;

  // 3. 方向性环境遮蔽（给底面、甲板悬挑与背阴折角增加厚重立体层次）
  float cavityAo = mix(0.60, 1.0, smoothstep(-0.65, 0.55, upDot));
  cavityAo *= 0.84 + 0.16 * smoothstep(0.15, 0.85, macroWear);
  material.occlusion = clamp(material.occlusion * cavityAo, 0.42, 1.0);

  // 4. 双半球海洋环境光照（天空冷蓝散射 + 下方海面青蓝反弹 + 掠射天光高光）
  vec3 skyAmb = mix(vec3(0.14, 0.19, 0.26), vec3(0.46, 0.64, 0.86), dayLit);
  vec3 seaBounce = (u_waterColor * 1.75 + vec3(0.03, 0.13, 0.18)) * (0.45 + 0.55 * dayLit);
  float hemi = clamp(upDot * 0.5 + 0.5, 0.0, 1.0);
  vec3 envIrradiance = mix(seaBounce, skyAmb, hemi);

  // 轻微太阳暖色侧补光与湿润带/高光面天空反射，避免背光船身死黑平涂
  vec3 reflWC = reflect(-viewWC, nWC);
  float reflUp = clamp(dot(reflWC, u_upWC) * 0.5 + 0.5, 0.0, 1.0);
  vec3 reflCol = mix(seaBounce * 1.25, skyAmb * 1.32, reflUp);
  float specBoost = mix(0.12, 0.78, wetline) * (1.0 - rough * 0.62);

  // 增强海面漫反射天光补光与向阳暖色直射微调，确保红/绿/白涂装清晰通透、绝不发黑。
  vec3 sunFill = vec3(1.0, 0.96, 0.88) * 0.55 * max(dot(nWC, sunWC), 0.0) * dayLit;
  vec3 envFill = albedo * envIrradiance * (0.42 * material.occlusion)
               + reflCol * fresnel * specBoost * (0.48 + 0.52 * dayLit)
               + albedo * sunFill;
  material.emissive += envFill;

  // 5. 水上视角隐藏深水下穿帮：相机在水上时，对深水下钢桩/绞刀架/挂件做合规渐隐并裁除，
  //    避免不透明材质忽略 alpha 或自带 emissive 透出水体成亮蓝块；相机入水后完整恢复水下结构。
  if (u_camAboveWater > 0.5 && relH < -2.4) discard;
  float deepMask = u_camAboveWater * (1.0 - smoothstep(-2.4, -0.45, relH));
  vec3 deepWaterCol = u_waterColor * 0.45;
  material.diffuse = mix(material.diffuse, deepWaterCol, deepMask * 0.90);
  material.emissive *= (1.0 - deepMask * 0.92);
}
`;

export interface MarineModelShaderHandle {
  readonly shader: Cesium.CustomShader;
  /** 每帧同步实时潮位、水体基色、时间及可选模型位置锚点（消除大尺度地球曲率引起的水线漂移）。 */
  update(
    seaZ: number,
    waterColor: readonly [number, number, number],
    timeSec: number,
    anchorWC?: Cesium.Cartesian3,
    camAboveWater?: boolean,
  ): void;
}

/** 创建可复用于任意海工 Cesium.Model 的公共环境光照与动态水线着色器。 */
export function createMarineModelShader(siteOrigin: { lon: number; lat: number }): MarineModelShaderHandle {
  const originWC = Cesium.Cartesian3.fromDegrees(siteOrigin.lon, siteOrigin.lat, 0.0, Cesium.Ellipsoid.WGS84, new Cesium.Cartesian3());
  const upWC = Cesium.Cartesian3.normalize(originWC, new Cesium.Cartesian3());
  const waterColorVec = new Cesium.Cartesian3(0.02, 0.195, 0.26);
  const anchorCarto = new Cesium.Cartographic();

  const shader = new Cesium.CustomShader({
    mode: Cesium.CustomShaderMode.MODIFY_MATERIAL,
    lightingModel: Cesium.LightingModel.PBR,
    uniforms: {
      u_seaZ: { type: Cesium.UniformType.FLOAT, value: 0.0 },
      u_time: { type: Cesium.UniformType.FLOAT, value: 0.0 },
      u_originWC: { type: Cesium.UniformType.VEC3, value: originWC },
      u_upWC: { type: Cesium.UniformType.VEC3, value: upWC },
      u_waterColor: { type: Cesium.UniformType.VEC3, value: waterColorVec },
      u_camAboveWater: { type: Cesium.UniformType.FLOAT, value: 1.0 },
    },
    fragmentShaderText: MARINE_MODEL_FRAGMENT_SHADER,
  });

  return {
    shader,
    update(seaZ, waterColor, timeSec, anchorWC, camAboveWater) {
      if (anchorWC) {
        // 将模型当前位置的 0 高程椭球面点与局部天顶设为基准，全球任意经纬度均无曲率误差。
        Cesium.Cartographic.fromCartesian(anchorWC, Cesium.Ellipsoid.WGS84, anchorCarto);
        Cesium.Cartesian3.fromRadians(anchorCarto.longitude, anchorCarto.latitude, 0.0, Cesium.Ellipsoid.WGS84, originWC);
        Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(originWC, upWC);
        shader.setUniform("u_originWC", originWC);
        shader.setUniform("u_upWC", upWC);
      }
      shader.setUniform("u_seaZ", seaZ);
      shader.setUniform("u_time", timeSec);
      Cesium.Cartesian3.fromElements(waterColor[0], waterColor[1], waterColor[2], waterColorVec);
      shader.setUniform("u_waterColor", waterColorVec);
      shader.setUniform("u_camAboveWater", camAboveWater === false ? 0.0 : 1.0);
    },
  };
}
