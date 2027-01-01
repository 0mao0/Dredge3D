/**
 * 水下滩面的砂色（纯函数 GLSL，无 uniform 依赖）。
 *
 * 从 seaGlsl.uwShade 里拆出来：砂色是「水下观感」的口味，不该混进
 * 水底通用的吸收/焦散着色里——那样水上隔着水面看滩面也会被改成砂色。
 * 现在由泥面材质按「相机是否入水」自行决定要不要替换原图色。
 */
export const SAND_GLSL = /* glsl */ `
float sandHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float sandNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(sandHash(i), sandHash(i + vec2(1.0, 0.0)), f.x),
             mix(sandHash(i + vec2(0.0, 1.0)), sandHash(i + vec2(1.0, 1.0)), f.x), f.y);
}

// 砂/泥底色：浅水偏明亮自然海砂，经水下 Beer-Lambert 吸收后呈现清透的青绿—碧蓝过渡；
// 多尺度沙波（1.8m 细波纹 + 6.5m 潮流沙垄）与细颗粒叠加，避免平板塑料感。
// 只服务水下路径（相机入水时由泥面材质替换原图色），水上口径不受影响。
vec3 uwSandAlbedo(vec2 p, float depth) {
  float dK = clamp(depth / 20.0, 0.0, 1.0);
  // 浅水明亮自然海砂，经红光吸收与焦散叠加后呈现图3般通透碧青；深处渐转冷蓝青砂
  vec3 shallowSand = vec3(0.66, 0.74, 0.66);
  vec3 deepSand = vec3(0.22, 0.44, 0.48);
  vec3 alb = mix(shallowSand, deepSand, dK);
  // —— 沙纹升级（2026-12-06 视觉批④，借 granular/09 分选波脊口径）——
  // 相位扭曲 t+0.45·sin t ＝不对称剖面：迎水缓坡宽、落水陡坡窄；
  // 主系沿潮流法向≈2.6m 纹距，次系斜交≈8m 沙垄；脊线随大尺度噪声蜿蜒。
  float warp = sandNoise(p * 0.065) * 4.5 + sandNoise(p * 0.22) * 1.4;
  float tA = (p.x * 0.78 + p.y * 0.62) * 2.4 + warp + sandNoise(p * 0.05) * 3.2;
  float tB = (p.x * 0.66 - p.y * 0.34) * 0.75 + sandNoise(p * 0.03) * 5.0;
  float gA = 0.5 + 0.5 * sin(tA + 0.45 * sin(tA));
  float gB = 0.5 + 0.5 * sin(tB + 0.35 * sin(tB));
  float ripple = max(gA, gB * 0.6);
  // 伪光向：相位平移 → 迎水面亮、落水面暗
  float shade = 0.5 + 0.5 * sin(tA - 0.9 + 0.3 * sin(tB));
  // 脊上分选暗条：粗粒矿物沿脊线富集，噪声控制不连续
  float armor = smoothstep(0.84, 0.99, gA) * (0.4 + 0.6 * sandNoise(p * 0.3));
  float grain = sandNoise(p * 1.6) * 0.55 + sandNoise(p * 0.42) * 0.45;
  float patchy = (sandNoise(p * 0.024) - 0.5) * 0.20;
  // 均值≈0.89 与旧版持平（水下"亮而清晰"口味），起伏带宽 ±0.18→±0.30
  float micro = (0.62 + 0.10 * grain + 0.28 * ripple + 0.16 * shade + patchy) * mix(1.0, 0.82, armor);
  return alb * micro;
}

// 直视滩面的沉积细节：泥斑打断细沙脊，亚像素颗粒随屏幕足迹淡出。
// 仰视反射仍只采样上面的低频砂色，远处波面不会复制近景颗粒。
vec3 uwBedSediment(vec2 p, float depth) {
  vec3 sand = uwSandAlbedo(p, depth);
  float footprint = max(length(dFdx(p)), length(dFdy(p)));
  float sorting = sandNoise(p * 0.69);
  float mud = smoothstep(0.32, 0.75, sorting * 0.68 + 0.32 * sandNoise(p * 0.19));
  float phase = dot(p, vec2(0.83, 0.56)) * 23.0 + sorting * 9.5 + 2.4 * sandNoise(p * 1.9);
  float ridges = sin(phase + 0.48 * sin(phase));
  float ridgeShade = ridges * (1.0 - smoothstep(0.035, 0.14, footprint))
                   * smoothstep(0.22, 0.76, sandNoise(p * 0.91 + 13.4)) * (1.0 - mud);
  float grains = (sandNoise(p * 38.0) - 0.5) * (1.0 - smoothstep(0.008, 0.034, footprint));
  return sand * mix(vec3(1.18, 1.14, 1.04), vec3(0.72, 0.66, 0.62), mud)
       * (1.0 + 0.20 * ridgeShade + 0.24 * grains);
}

// 按地质类型插值的水下底质：
// mudMix = 0.0 为海南岛洁净海边细白/浅金砂（清晰沙纹、高反射亮砂）；
// mudMix = 0.5 为默认示范海域混合砂底；
// mudMix = 1.0 为崇明岛长江口泥沙质淤泥底（灰黄褐粉砂淤泥斑块、缓起伏泥纹）。
vec3 uwBedSedimentTyped(vec2 p, float depth, float mudMix) {
  vec3 base = uwBedSediment(p, depth);
  float m = clamp(mudMix, 0.0, 1.0);
  if (abs(m - 0.5) < 0.005) return base;
  float patchN = sandNoise(p * 0.14) * 0.65 + sandNoise(p * 0.45) * 0.35;
  float fineGrain = (sandNoise(p * 2.8) - 0.5) * 0.14;
  // 海南洁净海边细砂：明亮暖白珊瑚/石英细砂，受焦散照射通透耀眼
  vec3 cleanBeachSand = mix(vec3(0.82, 0.80, 0.68), vec3(0.92, 0.89, 0.78), patchN) * (0.94 + fineGrain);
  // 崇明泥沙质淤泥：灰黄褐长江口沉积泥沙与深色淤泥斑块
  vec3 siltMud = mix(vec3(0.36, 0.33, 0.23), vec3(0.56, 0.49, 0.34), patchN) * (0.90 + fineGrain * 0.6);
  float beachW = clamp((0.5 - m) * 2.0, 0.0, 1.0);
  float mudW = clamp((m - 0.5) * 2.0, 0.0, 1.0);
  vec3 outCol = mix(base, base * 0.45 + cleanBeachSand * 0.72, beachW);
  return mix(outCol, base * 0.35 + siltMud * 0.78, mudW);
}

// 滩面湿面分带（2026-12-06 视觉批②，借 granular/02 毛细 fringe 口径）。
// rise＝滩面高程减水面（米，>0 为露滩）；hw＝本潮周期高潮与当前水面的落差。
// 湿带只作用水上相机的露滩像素；水下砂色本来即"湿"口径，不走这里。
vec3 sandWet(vec3 col, float rise, float hw, vec2 p, out float gloss) {
  //  fringe 宽≈0.45m，噪声抖边±40%，不做成等高线
  float w = 0.45 * (0.6 + 0.8 * sandNoise(p * 0.015));
  float fringe = 1.0 - smoothstep(0.0, w, rise);
  col *= mix(1.0, 0.6, fringe);
  col = mix(col, col * vec3(0.88, 0.97, 1.05), fringe * 0.6);
  // 高潮迹线：rise≈hw 处 0.2m 宽淡渍线；hw≤0（正处高潮）不画
  float line = (1.0 - smoothstep(0.0, 0.2, abs(rise - hw))) * step(0.05, hw);
  col = mix(col, col * vec3(1.15, 1.1, 0.95) + vec3(0.05, 0.04, 0.02), line * 0.6);
  gloss = fringe * 0.12;
  return col;
}
`;
