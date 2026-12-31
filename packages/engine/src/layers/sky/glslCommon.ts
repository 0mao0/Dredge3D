/**
 * 大气散射与体积云共享的 GLSL 片段。
 *
 * 依赖后处理阶段执行时 uniformState 仍持有场景相机这一 Cesium 行为
 * （Scene.render 在场景绘制与 postProcessStages.execute 之间不会重置
 * uniformState），因此 czm_inverseProjection / czm_inverseViewRotation /
 * czm_viewerPositionWC / czm_sunDirectionWC 均指向场景相机。
 */

export const GLSL_MATH = /* glsl */ `
const float PI = 3.141592653589793;

// 屏幕坐标 -> 世界空间射线方向
// 使用近平面 z=-1.0 反投影（eye.w = +1/near 恒正），避免近平面极小且远平面极大时
// z=+1.0 在 float32 下发生 (-1/2near + 1/2near) 灾难性相消导致 eye.w=0 → NaN 黑屏。
vec3 skyRayDir(vec2 uv) {
  vec2 ndc = uv * 2.0 - 1.0;
  vec4 clip = vec4(ndc, -1.0, 1.0);
  vec4 eye = czm_inverseProjection * clip;
  return normalize(czm_inverseViewRotation * (eye.xyz / eye.w));
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float saturate1(float x) { return clamp(x, 0.0, 1.0); }

// 地平线零之曙光式 remap：先饱和再线性插值
float remap(float v, float lo, float hi, float nlo, float nhi) {
  return nlo + saturate1((v - lo) / max(hi - lo, 1e-5)) * (nhi - nlo);
}

// 射线-球体求交，返回 (近根, 远根)；无交时 远 < 近
vec2 raySphere(vec3 ro, vec3 rd, float radius) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - radius * radius;
  float d = b * b - c;
  if (d < 0.0) return vec2(1e12, -1e12);
  d = sqrt(d);
  return vec2(-b - d, -b + d);
}

// 由世界坐标反算fragment到相机的距离（log 深度安全，防 eyeCoord.w=0 除零）
float fragWorldDistance(float depth) {
  if (depth >= 0.999999) return 1.0e9;
  vec4 eyeCoord = czm_windowToEyeCoordinates(gl_FragCoord.xy, depth);
  if (abs(eyeCoord.w) < 1e-12) return 1.0e9;
  return length(eyeCoord.xyz / eyeCoord.w);
}

// ---------- 大气散射（移植 wwwtyro/glsl-atmosphere，MIT） ----------

const float SKY_EARTH_R = 6371e3;
const float SKY_ATMO_R = 6471e3;
const float SKY_H_R = 8000.0;
const float SKY_H_M = 1200.0;

// 臭氧 Chappuis 吸收（iq 简化口径，2026-12-05）：密度峰值 ~25km、标高 15km，
// 绿-橙波段吸收最强、蓝几乎不吸收——长光程（低太阳、地平线带）压红绿留蔚蓝，
// 正是单次散射模型「灰闷发黄绿」缺失的那一项。纯解析、无 LUT。
const vec3 SKY_BETA_O3 = vec3(0.45, 2.26, 0.024) * 1e-6;
const float SKY_O3_CENTER = 25000.0;
const float SKY_O3_H = 15000.0;

// 臭氧数密度剖面：以 25km 为峰的高斯（近似分层），近地与高空都趋零。
float ozoneDensity(float h) {
  float d = (h - SKY_O3_CENTER) / SKY_O3_H;
  return exp(-d * d);
}

uniform vec3 uBetaR;
uniform float uBetaM;
uniform float uMieG;
uniform float uSunIntensity;

// 解析式单次散射：Rayleigh + Mie。对天空像素 maxDist 传 1e12，
// 对地景像素传 fragment 距离即可得到雾霭内散射。
// 射线没入虚拟球面时在入点截断（外部观察的弦穿地情形），
// 高度取 0 下限防 exp 过冲，避免地平线以下出现暗红消光带。
vec3 atmosphereScatter(vec3 ro, vec3 rd, vec3 sun, float maxDist, float primarySteps, float lightSteps) {
  vec2 ta = raySphere(ro, rd, SKY_ATMO_R);
  if (ta.y <= 0.0) return vec3(0.0);
  float t0 = max(ta.x, 0.0);
  float t1 = min(ta.y, maxDist);
  vec2 tg = raySphere(ro, rd, SKY_EARTH_R);
  if (tg.x > 0.0 && tg.x < t1) t1 = tg.x;
  if (t1 <= t0) return vec3(0.0);

  float mu = dot(rd, sun);
  float phR = 3.0 / (16.0 * PI) * (1.0 + mu * mu);
  float g = uMieG;
  float phM = 3.0 / (8.0 * PI) * (1.0 - g * g) * (1.0 + mu * mu) /
              ((2.0 + g * g) * pow(1.0 + g * g - 2.0 * g * mu, 1.5));

  float seg = (t1 - t0) / primarySteps;
  float odR = 0.0;
  float odM = 0.0;
  float odO = 0.0;
  vec3 sumR = vec3(0.0);
  vec3 sumM = vec3(0.0);
  float t = t0 + seg * 0.5;
  for (int i = 0; i < 32; i++) {
    if (float(i) >= primarySteps) break;
    vec3 p = ro + rd * t;
    float h = max(length(p) - SKY_EARTH_R, 0.0);
    float dR = exp(-h / SKY_H_R) * seg;
    float dM = exp(-h / SKY_H_M) * seg;
    odR += dR;
    odM += dM;
    odO += ozoneDensity(h) * seg; // 臭氧：只进消光，不产生内散射（吸收体）
    vec2 tl = raySphere(p, sun, SKY_ATMO_R);
    float lodR = 0.0;
    float lodM = 0.0;
    float lodO = 0.0;
    if (tl.y > 0.0) {
      float lseg = tl.y / lightSteps;
      float lt = lseg * 0.5;
      for (int j = 0; j < 8; j++) {
        if (float(j) >= lightSteps) break;
        vec3 lp = p + sun * lt;
        float lh = max(length(lp) - SKY_EARTH_R, 0.0);
        lodR += exp(-lh / SKY_H_R) * lseg;
        lodM += exp(-lh / SKY_H_M) * lseg;
        lodO += ozoneDensity(lh) * lseg;
        lt += lseg;
      }
    }
    vec3 atten = exp(-(uBetaR * (odR + lodR) + uBetaM * 1.1 * (odM + lodM)
                     + SKY_BETA_O3 * (odO + lodO)));
    sumR += atten * dR;
    sumM += atten * dM;
    t += seg;
  }
  return (sumR * uBetaR * phR + sumM * uBetaM * phM) * uSunIntensity;
}

// 沿视线到表面的光学深度（用于地景透过率）
void viewOpticalDepth(vec3 ro, vec3 rd, float dist, float steps, out vec3 odR, out float odM) {
  odR = vec3(0.0);
  odM = 0.0;
  float seg = dist / steps;
  float t = seg * 0.5;
  for (int i = 0; i < 12; i++) {
    if (float(i) >= steps) break;
    vec3 p = ro + rd * t;
    float h = max(length(p) - SKY_EARTH_R, 0.0);
    odR += vec3(exp(-h / SKY_H_R)) * seg;
    odM += exp(-h / SKY_H_M) * seg;
    t += seg;
  }
}

// 太阳方向透过率，用于日轮颜色。路径穿过臭氧层：低太阳时长斜程的
// 红绿吸收让日轮偏暖金但天穹依旧透蓝（2026-12-05 臭氧项与主散射同式）。
vec3 sunTransmittance(vec3 p, vec3 sun) {
  vec2 tl = raySphere(p, sun, SKY_ATMO_R);
  if (tl.y <= 0.0) return vec3(0.0);
  float odR = 0.0;
  float odM = 0.0;
  float odO = 0.0;
  float seg = tl.y / 8.0;
  float t = seg * 0.5;
  for (int i = 0; i < 8; i++) {
    vec3 lp = p + sun * t;
    float lh = max(length(lp) - SKY_EARTH_R, 0.0);
    odR += exp(-lh / SKY_H_R) * seg;
    odM += exp(-lh / SKY_H_M) * seg;
    odO += ozoneDensity(lh) * seg;
    t += seg;
  }
  return exp(-(uBetaR * odR + uBetaM * 1.1 * odM + SKY_BETA_O3 * odO));
}

// ACES 近似色调映射
vec3 acesFilm(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

// 色度保持的电影曲线（2026-12-05 天/云新默认）：ACES 的 shoulder 作用在亮度上、
// 按 rgb×(Lt/L) 回乘——通道比例（色相/饱和度）严格不变，根除「亮部洗白」（蓝不粉白）；
// 数值曲线与 acesFilm 逐点相同（肩部一路软到 L≈7 才归 1），
// 曝光、云亮度与 blown/dark 类验收口径因此零漂移，不需要重新标定。
vec3 softFilmic(vec3 x) {
  vec3 c = max(x, vec3(0.0));
  float L = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float Lt = (L * (2.51 * L + 0.03)) / (L * (2.43 * L + 0.59) + 0.14);
  return clamp(c * (Lt / max(L, 1e-4)), 0.0, 1.0);
}

// 近地天空底色：白天展开低亮度蓝色，暮光只修正蓝红之间缺绿的色偏。
vec3 skyBackgroundDisplay(vec3 color, float elevation, float altitude) {
  float ground = 1.0 - smoothstep(3000.0, 45000.0, altitude);
  float daylight = smoothstep(0.12, 0.48, elevation) * ground;
  vec3 lifted = mix(color, sqrt(color), daylight * 0.62);
  float twilight = smoothstep(-0.09, 0.02, elevation)
                 * (1.0 - smoothstep(0.12, 0.35, elevation)) * ground;
  float greenGap = max(0.0, 0.5 * (lifted.r + lifted.b) - lifted.g);
  lifted.g += twilight * greenGap * 0.65;
  return lifted;
}

// 在云合成之前解析日轮。窄角日光单独压缩到剩余显示亮度。
vec3 skySunDisplay(vec3 scatter, float skyExposure, vec3 ro, vec3 rd, vec3 sun, float exposure) {
  float angle = length(rd - sun); // 小角度下弦长近似弧度，比 acos(dot) 稳定。
  float radius = 0.00465;
  float aa = max(0.0001, 0.5 * fwidth(angle));
  float disc = 1.0 - smoothstep(radius - aa, radius + aa, angle);
  float elevation = dot(sun, normalize(ro));
  float horizonDip = sqrt(max(0.0, 1.0 - pow(SKY_EARTH_R / max(length(ro), SKY_EARTH_R), 2.0)));
  float visible = smoothstep(-radius, radius, elevation + horizonDip);
  vec3 transmitted = sunTransmittance(ro, sun) * max(uSunIntensity * exposure, 0.0);
  float power = dot(transmitted, vec3(0.2126, 0.7152, 0.0722));
  float direct = visible * (1.0 - exp(-power));
  vec3 sky = skyBackgroundDisplay(softFilmic(scatter * skyExposure), elevation,
                                  length(ro) - SKY_EARTH_R);
  // 低太阳附近的前向散射向日光色靠拢；侧向保留原先的天空颜色。
  float lowSun = 1.0 - smoothstep(0.12, 0.40, elevation);
  vec3 warm = mix(vec3(1.0), vec3(1.0, 0.80, 0.59), lowSun);
  float air = exp(-angle * angle / 0.025) * direct;
  float luminance = dot(sky, vec3(0.2126, 0.7152, 0.0722));
  vec3 sunlitAir = warm * (luminance / dot(warm, vec3(0.2126, 0.7152, 0.0722)));
  sky = mix(sky, min(sunlitAir, vec3(1.0)), air * lowSun * 0.88);
  float halo = direct * 0.42 / (1.0 + angle * angle / 0.00065);
  sky += (1.0 - sky) * warm * halo;
  vec3 core = mix(warm, vec3(1.0), 0.90);
  return mix(sky, max(sky, core), disc * direct);
}

// ---------- 体积云 ----------

float hgPhase(float mu, float g) {
  float g2 = g * g;
  return (1.0 / (4.0 * PI)) * (1.0 - g2) / pow(1.0 + g2 - 2.0 * g * mu, 1.5);
}

// 四瓣 Henyey-Greenstein 相位函数（cloud-lab trace.glsl 权重链移植）：
// 主前瓣银边 + 锐前瓣核心亮核 + 宽后瓣保持背光面通透。
// 归一保留：沿用 ×4π 与前瓣 clamp 7.5（移植契约 3）；权重 .22/.335/.043/.13。
float cloudPhase(float mu) {
  float fwd1 = min(hgPhase(mu, 0.64) * 4.0 * PI, 7.5);
  float fwd2 = min(hgPhase(mu, 0.89) * 4.0 * PI, 7.5);
  float back = hgPhase(mu, -0.28) * 4.0 * PI;
  return 0.22 + 0.335 * fwd1 + 0.043 * fwd2 + 0.13 * back;
}

// 三维噪声图集采样：n×n 瓦片铺 n*n 层数据切片，uvw 各轴周期 [0,1]。
// 两片线性版＝默认（warp/细节/卷云/光厚快速路径用）：每像素每步都要跑，
// 全部上四次采样会把高画质帧时打崩（实测 70→44 FPS）。
vec4 sample3DAtlas(sampler2D atlas, vec3 uvw, float tilesPerRow, float tilePx) {
  float total = tilesPerRow * tilesPerRow;
  float z = fract(uvw.z) * total;
  float z0 = floor(z);
  float zf = z - z0;
  vec2 uvin = (0.5 + fract(uvw.xy) * (tilePx - 1.0)) / tilePx;
  vec2 off0 = vec2(mod(z0, tilesPerRow), floor(z0 / tilesPerRow));
  float i1 = mod(z0 + 1.0, total);
  vec2 off1 = vec2(mod(i1, tilesPerRow), floor(i1 / tilesPerRow));
  vec4 s0 = textureLod(atlas, (off0 + uvin) / tilesPerRow, 0.0);
  vec4 s1 = textureLod(atlas, (off1 + uvin) / tilesPerRow, 0.0);
  return mix(s0, s1, zf);
}

// 四片 Catmull-Rom（周期 wrap）版：只给主密度采样的 base 用（2026-12-05 去切割）。
// 线性两片在切片界是二阶不连续——低仰角掠射穿层时露「千层糕」边纹；
// 三次核让密度剖面一阶连续，配合幂步进基本消除层边。
vec4 sample3DAtlasSmooth(sampler2D atlas, vec3 uvw, float tilesPerRow, float tilePx) {
  float total = tilesPerRow * tilesPerRow;
  float z = fract(uvw.z) * total;
  float z0 = floor(z);
  float zf = z - z0;
  vec2 uvin = (0.5 + fract(uvw.xy) * (tilePx - 1.0)) / tilePx;
  float iM = mod(z0 - 1.0 + total, total);
  float i1 = mod(z0 + 1.0, total);
  float i2 = mod(z0 + 2.0, total);
  vec2 offM = vec2(mod(iM, tilesPerRow), floor(iM / tilesPerRow));
  vec2 off0 = vec2(mod(z0, tilesPerRow), floor(z0 / tilesPerRow));
  vec2 off1 = vec2(mod(i1, tilesPerRow), floor(i1 / tilesPerRow));
  vec2 off2 = vec2(mod(i2, tilesPerRow), floor(i2 / tilesPerRow));
  vec4 sM = textureLod(atlas, (offM + uvin) / tilesPerRow, 0.0);
  vec4 s0 = textureLod(atlas, (off0 + uvin) / tilesPerRow, 0.0);
  vec4 s1 = textureLod(atlas, (off1 + uvin) / tilesPerRow, 0.0);
  vec4 s2 = textureLod(atlas, (off2 + uvin) / tilesPerRow, 0.0);
  float z2 = zf * zf;
  float z3 = z2 * zf;
  return 0.5 * (2.0 * s0 + (s1 - sM) * zf
    + (2.0 * sM - 5.0 * s0 + 4.0 * s1 - s2) * z2
    + (3.0 * (s0 - s1) + s2 - sM) * z3);
}
`;
