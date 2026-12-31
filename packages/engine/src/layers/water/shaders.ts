import { WATER_WAVE_GLSL } from "../../core/waterModel";
import { SEA_GLSL } from "../../core/seaGlsl";
import { dikeBedGlsl } from "../../core/dikeBed";
import { FFT_L } from "../../core/seaFft";

/**
 * 谱低通高度采样（open-water 迁移阶段一：活谱从只管法线升级为也驱动顶点几何）。
 * texH＝seaFftDriver 低通后（≥~16 m）的实空间高度纹理，按 FFT_L 米平铺；
 * u_fftDisp＝0 退纯解析波（iGPU 无浮点路径或水坞「谱顶点位移」开关关）。
 * 窗口权重（waterSurface.w）与波高倍率由调用方相乘，顶点、片元、水下三方
 * 同一式子——堤切、水深、斯涅尔窗缘因此与顶点几何保持一致。
 */
export const FFT_DISPLACE_GLSL = /* glsl */ `
uniform sampler2D u_texH;
uniform float u_fftDisp;
float fftHeightRaw(vec2 p) {
  return texture(u_texH, fract(p / ${FFT_L.toFixed(1)})).r * u_fftDisp;
}
`;

/** 水面两侧使用相同的谱斜率与米制短波相位。 */
export const WATER_DETAIL_GLSL = /* glsl */ `
// 解码网格法线中的中波坡度。
vec2 waterSpectrumSlope(vec3 rgb) {
  vec3 fine = rgb * 2.0 - 1.0;
  return -fine.xy / max(fine.z, 0.4) * 0.38;
}
// 两列可分辨短波，用同一水面坐标与波场时钟传播。
vec2 waterShortSlope(vec2 p, float t) {
  vec2 a = vec2(0.83, 0.56), b = vec2(-0.42, 0.91);
  return a * (0.085 * cos(dot(p,a)*7.0 - t*5.8 + sin(dot(p,b)*1.3)))
       + b * (0.060 * cos(dot(p,b)*4.9 - t*4.1));
}
`;

export const WATER_VERTEX = /* glsl */ `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec2 st;
in float batchId;
uniform float u_seaZ;
uniform float u_waveTimeV;
uniform float u_waveScaleV;
uniform vec2 u_focusV;
uniform vec2 u_sizeV;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec2 v_st;
${WATER_WAVE_GLSL}
${FFT_DISPLACE_GLSL}
void main() {
  vec4 wave = waterSurface(st * u_sizeV, u_focusV, u_waveTimeV, u_waveScaleV);
  vec4 p = czm_translateRelativeToEye(position3DHigh, position3DLow);
  // 位移＝潮位＋解析波＋低通谱波（同窗同倍率）；logDepth 必须在位移之后写。
  p.xyz += normal * (u_seaZ + wave.x + fftHeightRaw(st * u_sizeV) * wave.w * u_waveScaleV);
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_st = st;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
  // 对数深度必须由顶点侧写入；缺这一句时片元的 czm_writeLogDepth 拿到的是空值，
  // 水面深度和地球/地形对不上，远处会整片被地球盖掉（半水半没水的横缝）。
  czm_vertexLogDepth();
}
`;

/** 有限的环境反射与太阳 BRDF；白沫只由波峰压缩和岸边浅水触发。 */
export function waterFragment(dikeCount: number): string {
  return /* glsl */ `
uniform vec2 u_mPerSt;
uniform vec2 u_focus;
uniform float u_waveTime;
uniform float u_waveScale;
uniform sampler2D u_nm;
uniform float u_fftOn;
uniform float u_normalTile;
uniform sampler2D u_environment;
uniform float u_environmentOn;
uniform float u_sunMapReady;
uniform vec3 u_upWC;
uniform vec3 u_bodyColor;
uniform float u_fresCap;
uniform float u_alphaFloor;
uniform float u_underwater;   // 相机入水 1/0：网格水面整层让位给后处理程序化天窗
uniform float u_foam;         // 环境表面泡沫强度（0 = 关闭）
uniform vec4 u_rect;
uniform vec4 u_hBounds;
uniform vec2 u_hRange;
uniform sampler2D u_hmap;
uniform float u_hullActive;
uniform vec3 u_hullEye;
uniform vec3 u_hullRow0;
uniform vec3 u_hullRow1;
uniform vec3 u_hullRow2;
uniform vec3 u_hullAxis;
uniform vec3 u_hullBox;
uniform vec3 u_hullColor0;
uniform vec3 u_hullColor1;
uniform vec3 u_hullColor2;
${SEA_GLSL}
${WATER_WAVE_GLSL}
${FFT_DISPLACE_GLSL}
${dikeBedGlsl(dikeCount)}
${WATER_DETAIL_GLSL}
// 反射色和直射透光率共用同一半球坐标系。
vec2 waterSkyUV(vec3 direction) {
  vec3 east = normalize(cross(vec3(0.0, 0.0, 1.0), u_upWC));
  vec3 north = cross(u_upWC, east);
  return vec2(atan(dot(direction, north), dot(direction, east)) / 6.283185307 + 0.5,
                acos(clamp(dot(direction, u_upWC), 0.0, 1.0)) / 1.570796327);
}
// 按反射方向取天空辐亮度，不把云的 alpha 混入水面透明度。
vec3 waterEnvironment(vec3 direction) {
  if (u_environmentOn < 0.5) return seaSkyColor(direction, u_upWC);
  return texture(u_environment, waterSkyUV(direction)).rgb;
}
// 远海粗糙度柔化环境反射：近景保持单次采样，中远景用宽核滤波打散锐利云块并混入解析天光。
vec3 waterSoftEnvironment(vec3 direction, float rough) {
  if (u_environmentOn < 0.5) return seaSkyColor(direction, u_upWC);
  if (rough < 0.02) return waterEnvironment(direction);
  vec2 uv = waterSkyUV(direction);
  // 仰角略抬离地平底行，避免采样到环境图底部的浑浊灰带。
  uv.y = clamp(uv.y - 0.035 * rough, 0.0, 1.0);
  float radius = 0.012 + 0.085 * rough;
  vec3 acc = texture(u_environment, uv).rgb * 0.28;
  acc += texture(u_environment, clamp(uv + vec2(radius, 0.0), 0.0, 1.0)).rgb * 0.18;
  acc += texture(u_environment, clamp(uv - vec2(radius, 0.0), 0.0, 1.0)).rgb * 0.18;
  acc += texture(u_environment, clamp(uv + vec2(0.0, radius * 0.6), 0.0, 1.0)).rgb * 0.18;
  acc += texture(u_environment, clamp(uv - vec2(0.0, radius * 0.6), 0.0, 1.0)).rgb * 0.18;
  vec3 analytic = seaSkyColor(direction, u_upWC);
  return mix(acc, analytic, rough * 0.58);
}
// 逐波过滤：当一个像素跨过半个周期时移除该分量，避免掠射角下的锯齿。
vec2 capillarySlope(vec2 k, float phase, float strength) {
  float resolved = 1.0 - smoothstep(0.75, 3.14159, fwidth(phase));
  return normalize(k) * (strength * resolved * cos(phase));
}
// 解析射线与轴对齐包围盒求交（返回 vec2(tNear, tFar)）。
vec2 waterBoxHit(vec3 ro, vec3 rd, vec3 bMin, vec3 bMax) {
  vec3 invD = 1.0 / (rd + sign(rd + 1e-6) * 1e-6);
  vec3 t0 = (bMin - ro) * invD;
  vec3 t1 = (bMax - ro) * invD;
  vec3 tSmall = min(t0, t1);
  vec3 tBig = max(t0, t1);
  float tNear = max(max(tSmall.x, tSmall.y), tSmall.z);
  float tFar = min(min(tBig.x, tBig.y), tBig.z);
  return vec2(tNear, tFar);
}
// 解析值噪声及其梯度（用于近景沿风拉伸毛细碎浪，无周期网格与摩尔纹）。
vec3 waterNoise2D(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = seaHash(i);
  float b = seaHash(i + vec2(1.0, 0.0));
  float c = seaHash(i + vec2(0.0, 1.0));
  float d = seaHash(i + vec2(1.0, 1.0));
  float v = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  float dx = du.x * ((b - a) + (a - b - c + d) * u.y);
  float dy = du.y * ((c - a) + (a - b - c + d) * u.x);
  return vec3(v, dx, dy);
}
// 近景轻度风生毛细碎浪：温和柔化近水镜面，克制幅值避免波面显得杂乱嘈杂。
vec2 waterMicroRipple(vec2 p, float t, float windward, float footprint, float dist) {
  float mask = (1.0 - smoothstep(0.05, 0.45, footprint)) * (1.0 - smoothstep(18.0, 95.0, dist));
  if (mask <= 0.005) return vec2(0.0);
  mat2 wf = mat2(0.8910, 0.4540, -0.4540, 0.8910);
  vec2 aniso = vec2(0.85, 1.65);
  vec2 q = mod((wf * p) * aniso, 512.0);
  vec3 n1 = waterNoise2D(q * 0.85 + vec2(t * 0.42, -t * 0.28));
  vec2 localG = (n1.yz * 0.055) * aniso;
  return (transpose(wf) * localG) * (0.55 + 0.45 * windward) * mask;
}
// 将世界空间方向向量按行点积变换到浮体局部空间（规避 Cesium fabric 不支持 Matrix3 uniform）。
vec3 waterToHull(vec3 v) {
  return vec3(dot(u_hullRow0, v), dot(u_hullRow1, v), dot(u_hullRow2, v));
}
// 通用浮体—水面物理交互：在浮体归一化空间计算接触阴影 AO、吃水线拍浪白沫与波浪扰动浮体倒影。
vec4 waterHullInteraction(
  vec3 eyeToFragWC,
  vec3 reflDirWC,
  vec2 p,
  float surfH,
  float t,
  float solarLit,
  out float contactAo,
  out float contactFoam,
  out vec2 hullSlope
) {
  contactAo = 0.0;
  contactFoam = 0.0;
  hullSlope = vec2(0.0);
  if (u_hullActive < 0.5) return vec4(0.0);
  vec3 pHull = u_hullEye + waterToHull(eyeToFragWC);
  // 粗包围裁剪：远离浮体时零额外开销
  if (dot(pHull.xy, pHull.xy) > 28.0) return vec4(0.0);

  // 由浮体描述 uniform 还原水平米制坐标并计算圆角吃水线 SDF，不在着色器内硬编码具体船型
  float acrossM = pHull.x * u_hullAxis.x;
  float alongM = pHull.y * u_hullAxis.y + u_hullAxis.z;
  vec2 shipM = vec2(acrossM, alongM);
  vec2 halfCore = max(u_hullBox.xy - vec2(u_hullBox.z), vec2(0.5));
  vec2 q = abs(shipM) - halfCore;
  float sdf = length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - u_hullBox.z;
  float distM = max(sdf, 0.0);

  // 接触阴影 AO：紧贴浮体吃水线外侧遮挡天空半球光，让结构稳重压入海水
  contactAo = (1.0 - smoothstep(0.0, 10.0, distM)) * smoothstep(-3.5, 0.5, sdf + 3.5);

  // 吃水线动态拍浪泡沫：随实时波高 surfH 断续翻涌，多频噪声打碎边缘防生硬线框
  float lapWidth = clamp(2.0 + surfH * 1.15, 1.1, 3.2);
  float band = (1.0 - smoothstep(0.0, lapWidth, distM)) * smoothstep(-0.9, 0.25, sdf + 0.9);
  if (band > 0.005) {
    float n1 = seaNoise(p * 0.48 + vec2(t * 0.42, -t * 0.30));
    float n2 = seaNoise(p * 1.55 + vec2(-t * 0.72, t * 0.58));
    float n3 = seaNoise(p * 3.40 + vec2(t * 0.92, t * 0.48));
    float edgeFade = 1.0 - distM / lapWidth;
    float lace = smoothstep(0.38, 0.80, n1 * 0.38 + n2 * 0.38 + n3 * 0.24 + edgeFade * 0.36);
    contactFoam = band * lace * (0.46 + 0.30 * clamp(surfH + 0.5, 0.0, 1.0));
    vec2 outDir = normalize(shipM + vec2(1e-4));
    float ring = sin(distM * 3.4 - t * 3.8 + n1 * 2.4) * exp(-distM * 0.55);
    hullSlope = outDir * ring * 0.042 * band;
  }

  // 波浪扰动的通用浮体倒影：由 u_hullAxis / u_hullBox / u_hullColor0..2 驱动，无特定船型写死
  vec3 rHull = waterToHull(reflDirWC);
  float hx = max(u_hullBox.x / max(u_hullAxis.x, 1.0), 0.05);
  float hy = max(u_hullBox.y / max(u_hullAxis.y, 1.0), 0.15);
  float yc = -u_hullAxis.z / max(u_hullAxis.y, 1.0);
  vec2 hitHull = waterBoxHit(pHull, rHull, vec3(-hx, yc - hy, 0.92), vec3(hx, yc + hy, 1.84));
  vec2 hitDeck = waterBoxHit(pHull, rHull, vec3(-hx * 0.80, yc - hy * 0.74, 1.80), vec3(hx * 0.80, yc + hy * 0.74, 3.45));
  float tHit = 1e9;
  if (hitHull.y > max(hitHull.x, 0.0)) tHit = min(tHit, max(hitHull.x, 0.0));
  if (hitDeck.y > max(hitDeck.x, 0.0)) tHit = min(tHit, max(hitDeck.x, 0.0));
  if (tHit < 10.0) {
    vec3 hitP = pHull + rHull * tHit;
    vec3 shipCol = mix(u_hullColor0, u_hullColor1, smoothstep(1.36, 1.46, hitP.z));
    shipCol = mix(shipCol, u_hullColor2, smoothstep(1.78, 1.88, hitP.z));
    shipCol *= 0.65 + 0.45 * solarLit;
    float fade = exp(-tHit * 0.20) * smoothstep(0.86, 1.10, hitP.z);
    return vec4(shipCol, clamp(fade * 0.78, 0.0, 0.78));
  }
  return vec4(0.0);
}
czm_material czm_getMaterial(czm_materialInput input0) {
  // 水面网格仅渲染空气侧正面；水下及半浸水波峰背面交由水下后处理统一渲染，避免灰白塑料膜挡船。
  if (!gl_FrontFacing) discard;
  czm_material m = czm_getDefaultMaterial(input0);
  vec2 p = input0.st * u_mPerSt;
  float t = u_waveTime;
  float dist = length(input0.positionToEyeEC);
  vec4 wave = waterSurface(p, u_focus, t, u_waveScale);
  // 位移后的水面高度：解析波＋低通谱波（同窗同倍率）。堤切、水深、浅滩泡沫
  // 全用这个高度，与顶点几何一致——否则堤脚水线会飘离真实波面 ±0.3 m。
  float surfH = wave.x + fftHeightRaw(p) * wave.w * u_waveScale;
  vec3 up = normalize((czm_inverseView * vec4(input0.normalEC, 0.0)).xyz);
  vec3 east = normalize(cross(vec3(0.0, 0.0, 1.0), up));
  vec3 north = normalize(cross(up, east));
  float footprint = max(length(dFdx(p)), length(dFdy(p)));
  float detail = 1.0 - smoothstep(1.5, 16.0, footprint);
  // 远海次像素粗糙度：随像素足迹与距离增长，用于柔化锐利云倒影并抑制灰带。
  float farRough = clamp(max(smoothstep(1.8, 18.0, footprint), smoothstep(1200.0, 9000.0, dist)), 0.0, 1.0);
  vec2 uv = p / u_normalTile;
  // 活谱本身在运动，不再滚动坐标造成双倍速度；降级烘焙图才按秒平移。
  uv += (1.0 - u_fftOn) * t * vec2(0.006, 0.003);
  vec4 spectrum = texture(u_nm, fract(uv));
  vec2 slopeA = waterSpectrumSlope(spectrum.rgb);
  // 迎风坡短波陡峭、背风谷平缓（对齐 open-water 物理调制）
  float windward = clamp(0.57 + dot(slopeA + wave.yz, vec2(0.9, 1.9)), 0.0, 1.0);
  float waveScale = clamp(u_waveScale, 0.0, 1.0);

  // 精简为单组柔和次级旋转谱（约 65 m 尺度），补足自然不规则涌浪层次，
  // 去掉过去多层高频叠加造成的杂乱碎纹与噪点感。
  float bandBMask = (1.0 - smoothstep(0.6, 8.0, footprint)) * (1.0 - smoothstep(160.0, 750.0, dist));
  vec2 slopeB = vec2(0.0);
  float foamB = 0.0;
  if (bandBMask > 0.01) {
    mat2 rotB = mat2(0.7986, -0.6018, 0.6018, 0.7986);
    vec2 stretchB = vec2(1.0, 1.18);
    vec2 uvB = (rotB * uv) * (5.2 * stretchB) + vec2(0.31, 0.57) + vec2(0.008, -0.005) * t;
    vec4 specB = texture(u_nm, fract(uvB));
    vec3 fineB = specB.rgb * 2.0 - 1.0;
    vec2 rawB = (-fineB.xy / max(fineB.z, 0.45)) * stretchB;
    slopeB = (transpose(rotB) * rawB) * (0.65 + 0.35 * windward) * 0.16 * bandBMask;
    foamB = specB.a * bandBMask;
  }

  vec3 eyeToFragWC = (czm_inverseView * vec4(-input0.positionToEyeEC, 0.0)).xyz;
  float solarAltitude = dot(czm_sunDirectionWC, u_upWC);
  float solarLit = smoothstep(-0.02, 0.25, solarAltitude);

  vec2 slope = wave.yz + (slopeA * detail * 0.65 + slopeB) * waveScale;
  // 中远景抗锯齿大尺度涌浪微坡度：避免远海退化为光滑平板，同时随像素足迹淡出防摩尔纹。
  float farSwellMask = (1.0 - smoothstep(40.0, 180.0, footprint)) * smoothstep(0.0, 0.35, farRough);
  if (farSwellMask > 0.005) {
    float nFar = seaNoise(p * 0.0042 + vec2(0.06, -0.04) * t);
    float nFar2 = seaNoise(p * 0.0115 + vec2(-0.09, 0.07) * t);
    slope += vec2(nFar - 0.5, nFar2 - 0.5) * 0.044 * waveScale * farSwellMask;
  }
  vec3 nW = normalize(up - east * slope.x - north * slope.y);
  vec3 nEC = normalize((czm_view * vec4(nW, 0.0)).xyz);
  vec3 eye = normalize(input0.positionToEyeEC);
  float ndv = max(dot(nEC, eye), 0.01);
  float fresnel = 0.0204 + 0.9796 * pow(1.0 - ndv, 5.0);
  vec2 ll = mix(u_rect.xy, u_rect.zw, input0.st);
  vec2 huv = (ll - u_hBounds.xy) / max(u_hBounds.zw - u_hBounds.xy, vec2(0.00001));
  float inBed = step(0.0, huv.x) * step(huv.x, 1.0) * step(0.0, huv.y) * step(huv.y, 1.0);
  float bed = mix(u_hRange.x, u_hRange.y, texture(u_hmap, clamp(huv, 0.0, 1.0)).r);
  vec2 dike = vec2(-1000.0, 1000.0);
  if (u_dikeN > 0.5 && all(greaterThan(p, u_dikeBox.xy)) && all(lessThan(p, u_dikeBox.zw))) {
    dike = dikeBed(p, surfH);
  }
  // 水面片元自己就在 u_seaZ 高度上：高于水面的地面（含堤身）必须切洞。
  // 堤身不受 inBed 门控——床面热图分辨率到不了 48m 堤脚，靠它会把堤埋进水里。
  float dry = dike.x - (u_seaZ + surfH);
  if (dry > 0.0) discard;
  float depth = u_seaZ - max(mix(-30.0, bed, inBed), dike.x) + surfH;
  // 干滩不被涂蓝，海底无数据时仍保留独立深水。
  if (inBed > 0.5 && depth < -0.12) discard;
  // 堤坡浅水带不上青绿：只留在堤裙外，青绿不再糊住湿坡面。
  float shallow = (1.0 - smoothstep(0.1, 6.5, depth)) * inBed * (1.0 - step(-1e8, dike.x));
  vec3 body = mix(u_bodyColor, vec3(0.06, 0.42, 0.50), shallow * 0.8);
  vec3 light = normalize(czm_sunDirectionEC);
  vec3 halfVector = normalize(light + eye);
  // 轻度近景微纹：仅服务于近处日照粼光与柔和倒影波动，不再叠加多层陡峭高频噪声。
  vec2 ripple = waterShortSlope(p, t) * 0.12 + waterMicroRipple(p, t, windward, footprint, dist);
  float rippleWeight = 1.0 - smoothstep(0.10, 0.55, footprint);
  float rippleScale = clamp(u_waveScale, 0.0, 1.0);
  ripple *= rippleWeight * rippleScale;
  vec3 facetNormal = normalize((czm_view * vec4(normalize(nW - east*ripple.x - north*ripple.y), 0.0)).xyz);
  // 反射法线以舒展涌浪主法线为主、仅轻柔掺入近景微纹，保持连贯如水而非碎噪点。
  vec3 reflectionNormal = normalize(mix(nEC, facetNormal, 0.22));
  vec3 rawReflected = normalize((czm_inverseView * vec4(reflect(-eye, reflectionNormal), 0.0)).xyz);
  // 反射射线平缓折回地平线上方，避免波谷法线在云反射与暗底之间硬跳出灰白杂斑。
  float skyMask = smoothstep(-0.35, 0.12, dot(rawReflected, up) + 0.14);
  vec3 skyDir = normalize(rawReflected + up * max(0.03 - dot(rawReflected, up), 0.0));
  vec3 environment = waterSoftEnvironment(skyDir, farRough);

  // 通用浮体交互：接触阴影 AO、吃水线动态白沫与波浪扰动浮体倒影
  float hullAo = 0.0;
  float hullFoam = 0.0;
  vec2 hullSlope = vec2(0.0);
  vec4 hullRefl = waterHullInteraction(eyeToFragWC, rawReflected, p, surfH, t, solarLit, hullAo, hullFoam, hullSlope);
  environment *= 1.0 - hullAo * 0.42;

  float ndl = max(dot(nEC, light), 0.0);
  float ndh = max(dot(facetNormal, halfVector), 0.0);
  float facetView = max(dot(facetNormal, eye), 0.0);
  // 克制自然的波峰透射：只给最高薄浪尖一点微弱碧青透光，彻底去掉大面积荧光青条带。
  vec3 viewWC = normalize(-eyeToFragWC);
  vec3 viewHoriz = normalize(viewWC - up * dot(viewWC, up) + vec3(1e-5));
  vec3 sunHoriz = normalize(czm_sunDirectionWC - up * dot(czm_sunDirectionWC, up) + vec3(1e-5));
  float backlight = pow(clamp(-dot(viewHoriz, sunHoriz), 0.0, 1.0), 4.0);
  float crest = smoothstep(0.28, 0.88, surfH + spectrum.a * 0.25);
  vec3 sss = (body * 1.15 + vec3(0.005, 0.075, 0.085)) * (0.12 + 0.24 * backlight) * crest * solarLit;
  vec3 scatter = body * (0.76 + 0.30 * ndl + 0.10 * crest) * (1.0 - hullAo * 0.22) + sss;
  vec3 bounced = scatter * 0.92 + body * 0.22 * (0.5 + 0.5 * solarLit);
  vec3 skyReflect = mix(bounced, environment, 0.78 + 0.22 * skyMask);
  // 浮体波浪倒影叠在最终水面反射层上，确保平视掠射角下仍能看清吃水线下方摇曳碎影
  skyReflect = mix(skyReflect, hullRefl.rgb, hullRefl.a);
  // 掠射角远海温和收束有效反射上限，保留深蓝层次而不把云块整片贴到海面。
  float farGrazing = farRough * (1.0 - smoothstep(0.02, 0.22, ndv));
  float reflMix = clamp(fresnel * u_fresCap * mix(1.0, 0.72, farGrazing), 0.0, 0.86);
  vec3 col = mix(scatter, skyReflect, reflMix);
  // 晴日波光（2026-12-05 明媚轮；2026-12-13 压成砂粒）：太阳镜射区内阈值化
  // 世界锚定 0.25m 平滑值噪声场，切出稀疏圆砂粒。旧版 0.8m 直角闪烁格整格点亮，
  // 近景看是一块块方形拼贴（用户 2026-12-13 圈图指出）；噪声场阈值化后粒圆而散。
  // p 是站点大平面坐标（~2e5 m），哈希前先 mod 收小坐标：
  // 否则 sin(2e7) 浮点退化会让闪烁整块成斑（1024 周期≈410m，近景尺度看不出重复）。
  // 距离窗与泡沫同源掐远景；footprint 窗掐中距离亚像素粒防高频摩尔纹。
  vec2 gp = mod(p * 4.0 + vec2(5.0, 3.5) * t, 4096.0);
  vec2 gi = floor(gp);
  vec2 gw = fract(gp);
  gw = gw * gw * (3.0 - 2.0 * gw);
  float n00 = fract(sin(dot(gi, vec2(12.9898, 78.233))) * 43758.5453);
  float n10 = fract(sin(dot(gi + vec2(1.0, 0.0), vec2(12.9898, 78.233))) * 43758.5453);
  float n01 = fract(sin(dot(gi + vec2(0.0, 1.0), vec2(12.9898, 78.233))) * 43758.5453);
  float n11 = fract(sin(dot(gi + vec2(1.0, 1.0), vec2(12.9898, 78.233))) * 43758.5453);
  float grain = mix(mix(n00, n10, gw.x), mix(n01, n11, gw.x), gw.y);
  // 以微面斜率分布聚集镜射光；远处像素覆盖多个波面时，展宽波瓣而非整片点亮。
  // 四组余弦斜率的总均方约为 0.015；只回补随像素足迹消失的部分。
  float unresolvedVariance = 0.015 * rippleScale * rippleScale * (1.0 - rippleWeight * rippleWeight);
  float variance = mix(0.014, 0.0038, detail) + unresolvedVariance;
  float nh2 = max(ndh * ndh, 0.0001);
  float distribution = exp((nh2 - 1.0) / (variance * nh2)) / (3.14159 * variance * nh2 * nh2);
  float vh = max(dot(eye, halfVector), 0.001);
  float fresSun = 0.0204 + 0.9796 * pow(1.0 - vh, 5.0);
  float masking = min(1.0, 2.0 * ndh * min(facetView, ndl) / vh);
  float facet = mix(1.0, mix(0.12, 2.8, smoothstep(0.40, 0.76, grain)), 1.0 - smoothstep(0.09, 0.35, footprint));
  float solarLobe = min(3.0, 0.10 * distribution * fresSun * masking * facet / max(4.0 * ndv, 0.10));
  // 子像素亮点无法独立显示时平滑压缩峰值，避免展宽后在显示端形成更大的白平台。
  solarLobe /= 1.0 + 2.4 * smoothstep(0.12, 0.70, footprint) * solarLobe;
  float sunAccess = u_sunMapReady > 0.5 ? texture(u_environment, waterSkyUV(czm_sunDirectionWC)).a : 1.0;
  col += sunAccess * solarLobe * (1.0 - hullAo * 0.65) * smoothstep(0.0, 0.045, solarAltitude)
       * mix(vec3(1.0, 0.70, 0.39), vec3(1.0, 0.95, 0.84), smoothstep(0.055, 0.40, solarAltitude));
  // 收窄岸线泡沫窗口（0.6 → 0.35 m）：浅滩上原来一大片云状白斑，掠射时像脏阴影。
  float shore = (1.0 - smoothstep(0.05, 0.35, depth)) * smoothstep(-0.1, 0.1, depth) * inBed;
  float dikeFoam = (1.0 - smoothstep(0.3, 2.2, dike.y)) * smoothstep(-0.2, 0.0, dike.y);
  // 去掉沿 x 的正弦调制：它的波长 ~90 m，在掠射视角下会把浅滩泡沫拉成一片片斜向亮带。
  // 再加 2 km 距离窗：远景完全不画泡沫，岸线白沫只在低空近景出现。
  float foamNear = 1.0 - smoothstep(1400.0, 2200.0, dist);
  float shoreMask = max(shore, dikeFoam);
  float foam = shoreMask * 0.5 * foamNear;
  float crestFoam = u_fftOn * (spectrum.a * 0.20 + foamB * 0.08) * detail * foamNear;
  foam += crestFoam + hullFoam * foamNear;
  // 环境表面泡沫：默认 u_foam=0 关闭，用户主动在面板调大时才叠丝状风纹。
  float envFoam = seaFoam(p, t, 1.0) * u_foam * foamNear;
  foam += envFoam;
  // 2–6 km 只保留一道极淡的岸线亮边（6% 强度）：真实航拍里这个距离只剩这点亮度差，
  // 不再画离散泡沫形状，免得掠射时又变成条纹。
  foam += shoreMask * 0.06 * (1.0 - smoothstep(2000.0, 6000.0, dist));
  vec3 foamColor = mix(vec3(0.84, 0.91, 0.92), vec3(0.95, 0.98, 0.98), clamp(hullFoam + crestFoam, 0.0, 1.0));
  col = mix(col, foamColor, clamp(foam, 0.0, 0.68));
  // 远景雾：不再对朝下的 -eye 采样环境图（会钳到地平底行形成灰带），
  // 改为带轻微正仰角的地平天光，并轻柔偏向海天蓝调。
  vec3 horizonDir = normalize((czm_inverseView * vec4(-eye, 0.0)).xyz + u_upWC * 0.06);
  vec3 hazeSky = mix(seaSkyColor(horizonDir, u_upWC), waterSoftEnvironment(horizonDir, 1.0), 0.30);
  hazeSky = mix(hazeSky, body * 2.2 + vec3(0.08, 0.16, 0.24), 0.25);
  float fog = 1.0 - exp(-max(dist - 4000.0, 0.0) / 85000.0);
  col = mix(col, hazeSky, fog * 0.38);
  float edge = smoothstep(0.0, 0.012, min(min(input0.st.x, input0.st.y), min(1.0-input0.st.x, 1.0-input0.st.y)));
  m.diffuse = col;
  m.specular = 0.0;
  // 基于真实水深的 Beer-Lambert 不透明度：
  // 浅滩（inBed=1 且水深小）清澈透底；开阔深海（水深≈30m 或无床面数据）物理透射率近乎为 0，
  // 必须达到扎实深海不透明度，防止底层影像或灰白占位底图透穿把海水洗成灰金属板。
  // 当用户主动将 u_alphaFloor 拉近 0 时仍线性放透以保留调参控制力。
  float depthOpacity = mix(1.0, 1.0 - exp(-max(depth, 0.05) * 0.34), inBed);
  float deepAlpha = clamp(0.965 * smoothstep(0.0, 0.20, u_alphaFloor), 0.0, 0.985);
  float shallowAlpha = clamp(u_alphaFloor * 0.45, 0.12, deepAlpha);
  float baseAlpha = mix(shallowAlpha, max(u_alphaFloor, deepAlpha), depthOpacity);
  float meshKeep = 1.0 - smoothstep(0.45, 0.95, u_underwater);
  m.alpha = clamp(mix(baseAlpha, 0.99, fresnel * 0.85) + foam * 0.55 + hullRefl.a * 0.25, 0.0, 0.995) * edge * meshKeep;
  return m;
}
`;
}
